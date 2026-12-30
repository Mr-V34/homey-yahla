'use strict';

const Homey = require('homey');
const dgram = require('dgram');
const { createReceiver, handlePacket } = require('./lib/receiver');
const { loadStore } = require('./lib/registry');
const { handleEvent } = require('./lib/detector');
const { tokensFor, notificationFor } = require('./lib/alerts');
const { loadConfig, checkConfig } = require('./lib/config');
const { applyDeviceAction, deviceList } = require('./lib/admin');
const { createGuard, remember, isTampered } = require('./lib/guard');
const pin = require('./lib/pin');
const { createSessions, openSession, useSession } = require('./lib/session');
const watch = require('./lib/watch');
const { reportText } = require('./lib/report');
const hold = require('./lib/hold');

// ── YAHLA ─────────────────────────────────────────────────────────────────────
// Listens for syslog on UDP, turns client events into neutral events, and
// alerts on devices the owner has not approved. It never acts on the network.
// Logs hold counts only, never MAC or IP addresses. Owner changes need the PIN
// when one is set.

const PORT = 5514;
const SAVE_MS = 60 * 1000;
const SLOW_SAVE_MS = 15 * 60 * 1000; // device list for known devices, and the counters
const TAMPER_NOTE_MS = 60 * 1000;
const REPORT_KEY = 'report';
// Timeline levels. 'always' ignores the owner's log level: serious alarms must
// never be hidden (fail loud).
const LOG_RANK = { minimum: 1, extended: 2, debug: 3 };
const ALARM_LEVEL = {
  silence: 'always', tamper: 'always', socket: 'always', socketBack: 'always', flood: 'always', storeProblem: 'always',
  forged: 'extended', unknown: 'debug', resumed: 'debug',
};
const KEYS = {
  devices: 'devices', config: 'config', pin: 'pin', pinGuard: 'pinGuard', stats: 'stats',
};
const GUARDED = [KEYS.devices, KEYS.config, KEYS.pin, KEYS.pinGuard];

class YahlaApp extends Homey.App {

  async onInit() {
    const s = this.homey.settings;
    this.pendingAlarms = [];
    const loaded = loadStore(s.get(KEYS.devices));
    this.store = loaded.store;
    const conf = loadConfig(s.get(KEYS.config));
    this.config = conf.config;
    const rawPin = s.get(KEYS.pin);
    this.pinRecord = pin.validRecord(rawPin) ? rawPin : null;
    const g = s.get(KEYS.pinGuard);
    this.pinGuard = g && Number.isFinite(g.fails) && Number.isFinite(g.lockedUntil) ? g : { fails: 0, lockedUntil: 0 };
    for (const [what, problem] of [['devices', loaded.problem], ['config', conf.problem]]) {
      if (problem && problem !== 'empty') {
        this.error(`${what}: ${problem}`);
        this.pendingAlarms.push({ kind: 'storeProblem', severity: 'HIGH', data: { what, problem } });
      }
    }
    if (rawPin !== null && rawPin !== undefined && !pin.validRecord(rawPin)) {
      this.error('pin: invalid');
      this.pendingAlarms.push({ kind: 'storeProblem', severity: 'HIGH', data: { what: 'pin', problem: 'invalid' } });
    }

    // Write back what was loaded (migrates old versions), then start guarding.
    this.guard = createGuard(GUARDED);
    this.lastTamperNote = new Map();
    this.writeGuarded(KEYS.devices, this.store);
    this.writeGuarded(KEYS.config, this.config);
    this.writeGuarded(KEYS.pin, this.pinRecord);
    this.writeGuarded(KEYS.pinGuard, this.pinGuard);
    this.onSettingChange = (key) => this.checkTamper(key);
    s.on('set', this.onSettingChange);
    s.on('unset', this.onSettingChange);

    this.saveNow = false;
    this.saveLater = false;
    this.lastSlowSave = Date.now();
    this.pinQueue = Promise.resolve();
    this.sessions = createSessions();
    this.held = hold.createHold();
    this.holdTimer = null;
    this.rx = createReceiver();
    this.trigger = this.homey.flow.getTriggerCard('unknown_device');
    this.alarmTrigger = this.homey.flow.getTriggerCard('system_alarm');
    this.reportTrigger = this.homey.flow.getTriggerCard('daily_report');
    // The wait for logs goes on over a restart.
    this.watch = watch.createWatch(Date.now(), watch.storedLastPacket(s.get(KEYS.stats), Date.now()));
    this.initReportDate();
    this.pendingAlarms.forEach((a) => this.sendAlarm(a));
    this.pendingAlarms = [];
    this.listening = false;

    this.socketDown = false;
    this.openSocket();

    this.saveTimer = this.homey.setInterval(() => this.everyMinute(), SAVE_MS);
    this.log(`started, ${Object.keys(this.store.devices).length} known devices`);
  }

  // Also the retry: everyMinute calls this again while there is no socket.
  openSocket() {
    const sock = dgram.createSocket({ type: 'udp4' });
    this.socket = sock;
    sock.on('message', (buf, rinfo) => this.onPacket(buf, rinfo));
    sock.on('error', (err) => {
      if (this.socket !== sock) return; // an old socket; a newer one is in use
      const code = typeof err.code === 'string' ? err.code.slice(0, 32) : 'unknown';
      this.closeSocket();
      // Fail loud, once per outage: without the socket YAHLA sees nothing.
      // The retry every minute stays silent, so the log does not fill up.
      if (!this.socketDown) {
        this.error(`socket error: ${code}`);
        this.socketDown = true;
        this.sendAlarm({ kind: 'socket', severity: 'CRITICAL', data: { code } });
      }
    });
    sock.on('listening', () => {
      this.listening = true;
      this.log(`listening on UDP ${PORT}`);
      if (this.socketDown) {
        this.socketDown = false;
        this.sendAlarm({ kind: 'socketBack', severity: 'INFO', data: {} });
      }
    });
    sock.bind(PORT);
  }

  // ── Packets and alerts ──────────────────────────────────────────────────────

  onPacket(buf, rinfo) {
    try {
      const now = Date.now();
      const sender = rinfo && typeof rinfo.address === 'string' ? rinfo.address : null;
      const event = handlePacket(this.rx, buf, now, sender, this.config);
      const outcome = this.rx.last;
      const alarms = watch.notePacket(this.watch, now, outcome === 'foreign' || outcome === 'dropped' ? outcome : 'accepted');
      if (outcome !== 'foreign' && outcome !== 'dropped') alarms.push(...watch.noteResult(this.watch, now, outcome));
      if (event) {
        const isNew = !(event.mac in this.store.devices);
        if (event.name) this.watch.day.named += 1;
        const alert = handleEvent(this.store, event, this.config);
        // A new device or an alert is saved at the next tick; a known device may wait.
        if (isNew || alert) this.saveNow = true; else this.saveLater = true;
        alarms.push(...watch.noteEvent(this.watch, now, isNew));
        // A held Wi-Fi alert for this device gets the IP and name from this line.
        const filled = hold.fillHeld(this.held, event, this.config);
        if (filled) this.passAlert(filled, now, alarms);
        else if (alert && hold.holdAlert(this.held, alert, now)) this.armHold();
        else if (alert) this.passAlert(alert, now, alarms);
      }
      alarms.forEach((a) => this.sendAlarm(a));
    } catch (err) {
      // One bad packet must never take the app down.
      this.error(`packet failed: ${err.message}`);
    }
  }

  // The alert cap (watch) decides whether a device alert may go out.
  passAlert(alert, now, alarms) {
    const gate = watch.allowDeviceAlert(this.watch, now);
    alarms.push(...gate.alarms);
    if (gate.allowed) this.sendAlert(alert);
  }

  // One timer for all held alerts; it sends those whose wait is over.
  armHold(delay = hold.HOLD_MS) {
    if (this.holdTimer) return;
    this.holdTimer = this.homey.setTimeout(() => this.releaseHeld(), Math.max(delay, 100));
  }

  releaseHeld() {
    this.holdTimer = null;
    try {
      const now = Date.now();
      const alarms = [];
      hold.takeDue(this.held, now).forEach((a) => this.passAlert(a, now, alarms));
      alarms.forEach((a) => this.sendAlarm(a));
      if (this.held.size) this.armHold(hold.nextDue(this.held) - now);
    } catch (err) {
      this.error(`held alerts failed: ${err.message}`);
    }
  }

  sendAlert(alert) {
    this.log(`alert ${alert.type} ${alert.severity}`);
    const n = notificationFor(alert, this.config.logLevel, (ms) => this.formatTime(ms), this.homey.__('alert.privateNote'));
    this.notify(n.key, n.tokens, 'minimum');
    this.trigger.trigger(tokensFor(alert))
      .catch((err) => this.error(`trigger failed: ${err.message}`));
  }

  // System alarms (fail loud): timeline + Flow trigger "system_alarm".
  sendAlarm(a) {
    const key = a.kind === 'flood' && a.data.capped ? 'alarm.floodCap' : `alarm.${a.kind}`;
    // What could not be read is a code; the owner gets it in words.
    const data = a.kind === 'storeProblem' ? { ...a.data, what: this.homey.__(`alarm.what.${a.data.what}`) } : a.data;
    const text = this.homey.__(key, data);
    this.log(`alarm ${a.kind} ${a.severity}`);
    if (this.shows(ALARM_LEVEL[a.kind] || 'always')) {
      this.homey.notifications.createNotification({ excerpt: this.stamp(text) })
        .catch((err) => this.error(`notification failed: ${err.message}`));
    }
    this.alarmTrigger.trigger({ kind: a.kind, severity: a.severity, message: text.replace(/\*\*/g, '') })
      .catch((err) => this.error(`trigger failed: ${err.message}`));
  }

  // Does the owner's log level let this go to the timeline?
  shows(level) {
    if (level === 'always') return true;
    const own = (this.config && LOG_RANK[this.config.logLevel]) || LOG_RANK.extended;
    return own >= LOG_RANK[level];
  }

  formatTime(ms) {
    return watch.formatLocal(ms, this.homey.clock.getTimezone());
  }

  // Date and time first, so a push message on the phone says when it happened.
  stamp(text) {
    return `${this.formatTime(Date.now())} - ${text}`;
  }

  notify(key, tokens, level) {
    if (!this.shows(level)) return;
    this.homey.notifications.createNotification({ excerpt: this.stamp(this.homey.__(key, tokens)) })
      .catch((err) => this.error(`notification failed: ${err.message}`));
  }

  // ── Storage and tamper guard ────────────────────────────────────────────────

  writeGuarded(key, value) {
    remember(this.guard, key, value);
    this.homey.settings.set(key, value);
  }

  ownValue(key) {
    if (key === KEYS.devices) return this.store;
    if (key === KEYS.config) return this.config;
    if (key === KEYS.pin) return this.pinRecord;
    return this.pinGuard;
  }

  // Someone wrote a guarded key from outside: put the app's value back and say so.
  checkTamper(key) {
    try {
      if (!isTampered(this.guard, key, this.homey.settings.get(key))) return;
      this.error(`TAMPER: setting "${key}" was changed outside the app, restored`);
      this.writeGuarded(key, this.ownValue(key));
      const now = Date.now();
      if (now - (this.lastTamperNote.get(key) || 0) >= TAMPER_NOTE_MS) {
        this.lastTamperNote.set(key, now);
        this.sendAlarm({ kind: 'tamper', severity: 'CRITICAL', data: { key } });
      }
    } catch (err) {
      this.error(`tamper check failed: ${err.message}`);
    }
  }

  // ── Every minute: silence check, daily report, saving ───────────────────────

  everyMinute() {
    try {
      if (!this.socket) this.openSocket();
      this.checkSilence();
      this.maybeReport();
    } catch (err) {
      this.error(`minute check failed: ${err.message}`);
    }
    this.save();
  }

  checkSilence() {
    watch.tick(this.watch, Date.now(), this.config.silenceMinutes * 60 * 1000).forEach((a) => this.sendAlarm(a));
  }

  localNow() {
    return watch.localTime(Date.now(), this.homey.clock.getTimezone());
  }

  // The first report comes the next time the report hour is reached, not at once.
  initReportDate() {
    const r = this.homey.settings.get(REPORT_KEY);
    if (!r || typeof r.lastDate !== 'string') {
      const { date, hour } = this.localNow();
      this.homey.settings.set(REPORT_KEY, { v: 1, lastDate: hour >= this.config.reportHour ? date : '' });
    }
  }

  maybeReport() {
    const { date, hour } = this.localNow();
    const r = this.homey.settings.get(REPORT_KEY) || {};
    if (hour < this.config.reportHour || r.lastDate === date) return;
    this.homey.settings.set(REPORT_KEY, { v: 1, lastDate: date });
    const now = Date.now();
    const day = watch.takeDay(this.watch, now);
    const counts = this.statusCounts();
    const text = reportText(this.config.report === 'full' ? 'full' : 'short', {
      listening: this.listening,
      silent: this.watch.silent,
      lastPacket: this.watch.lastPacket ? this.formatTime(this.watch.lastPacket) : null,
      since: this.formatTime(day.since),
      accepted: day.accepted,
      newDevices: day.newDevices,
      events: day.events,
      unknown: day.unknown,
      alerts: day.alerts,
      suppressed: day.suppressed,
      alarms: day.alarms,
      foreign: day.foreign,
      fresh: counts.new,
      approved: counts.approved,
      ignored: counts.ignored,
    }, (key, tokens) => this.homey.__(key, tokens));
    this.log('daily report');
    if (this.config.report !== 'off') {
      this.homey.notifications.createNotification({ excerpt: this.stamp(text) })
        .catch((err) => this.error(`notification failed: ${err.message}`));
    }
    // The heartbeat for Flows: fires every day, also when the timeline report is off.
    this.reportTrigger.trigger({ report: text.replace(/\*\*/g, '') })
      .catch((err) => this.error(`trigger failed: ${err.message}`));
  }

  // The device list is written at the next tick for a new device or an alert
  // (saveNow), else at most every SLOW_SAVE_MS, like the counters. force = at shutdown.
  save(force = false) {
    try {
      const now = Date.now();
      const slow = force || now - this.lastSlowSave >= SLOW_SAVE_MS;
      if (this.saveNow || (this.saveLater && slow)) {
        this.writeGuarded(KEYS.devices, this.store);
        this.saveNow = false;
        this.saveLater = false;
      }
      if (slow) {
        const counts = this.statusCounts();
        const sig = Object.values(counts).join(',');
        if (sig !== this.lastStatsSig) {
          this.homey.settings.set(KEYS.stats, {
            v: 2, ...counts, lastPacket: this.watch.lastPacket, at: new Date().toISOString(),
          });
          this.lastStatsSig = sig;
        }
        this.lastSlowSave = now;
      }
    } catch (err) {
      this.error(`save failed: ${err.message}`);
    }
  }

  statusCounts() {
    const states = { new: 0, approved: 0, ignored: 0 };
    for (const d of Object.values(this.store.devices)) states[d.s] += 1;
    return { ...this.rx.counters, ...states };
  }

  // ── Owner actions (Web API, settings page) ──────────────────────────────────
  // With a PIN set, the page unlocks once with the PIN and then uses a session
  // token for changes. Without a PIN, changes need nothing (the PIN is optional).

  // One PIN check at a time, so parallel calls cannot slip past the lock.
  serial(fn) {
    const run = this.pinQueue.then(fn, fn);
    this.pinQueue = run.catch(() => {});
    return run;
  }

  async tryPin(given) {
    const now = Date.now();
    if (!this.pinRecord) return 'noPin';
    if (pin.isLocked(this.pinGuard, now)) return 'locked';
    const ok = await pin.pinMatches(this.pinRecord, given);
    this.pinGuard = pin.afterTry(this.pinGuard, ok, now);
    this.writeGuarded(KEYS.pinGuard, this.pinGuard);
    if (!ok) {
      this.log('wrong PIN');
      return 'wrong';
    }
    if (pin.needsRehash(this.pinRecord)) {
      this.pinRecord = await pin.hashPin(given);
      this.writeGuarded(KEYS.pin, this.pinRecord);
      this.log('PIN hash upgraded');
    }
    return 'ok';
  }

  pinFail(code) {
    return { ok: false, code, triesLeft: pin.MAX_FAILS - (this.pinGuard.fails || 0) };
  }

  // 'ok' when a change may go ahead: no PIN set, or a live session token.
  allowed(token) {
    if (!this.pinRecord) return true;
    return useSession(this.sessions, token, Date.now());
  }

  // Counts and lock state are always shown. Addresses (senders, settings,
  // devices) only to an unlocked page when a PIN is set.
  getStatus(body) {
    const status = {
      listening: this.listening,
      counts: this.statusCounts(),
      pinSet: Boolean(this.pinRecord),
      locked: pin.isLocked(this.pinGuard, Date.now()),
      lockedUntil: this.pinGuard.lockedUntil || 0,
      triesLeft: pin.MAX_FAILS - (this.pinGuard.fails || 0),
      silent: this.watch.silent,
      lastPacket: this.watch.lastPacket,
      unlocked: this.allowed((body || {}).token),
    };
    if (status.silent) status.silenceMinutes = this.config.silenceMinutes; // for the warning text
    if (!status.unlocked) return status;
    status.senders = [...this.rx.senders.entries()].map(([ip, x]) => ({
      ip, count: x.count, last: x.last, allowed: x.allowed,
    }));
    status.config = this.config;
    return status;
  }

  getDevices(body) {
    if (!this.allowed((body || {}).token)) return { ok: false, code: 'needUnlock' };
    return { ok: true, devices: deviceList(this.store) };
  }

  unlock(body) {
    return this.serial(async () => {
      if (!this.pinRecord) return { ok: true, code: 'open' };
      const res = await this.tryPin((body || {}).pin);
      if (res !== 'ok') return this.pinFail(res);
      return { ok: true, code: 'unlocked', token: openSession(this.sessions, Date.now()) };
    });
  }

  setPin(body) {
    return this.serial(async () => {
      const { token, newPin } = body || {};
      if (!this.allowed(token)) return { ok: false, code: 'needUnlock' };
      if (!pin.validPin(newPin)) return { ok: false, code: 'invalid' };
      const first = !this.pinRecord;
      this.pinRecord = await pin.hashPin(newPin);
      this.writeGuarded(KEYS.pin, this.pinRecord);
      // Every other open page must unlock with the new PIN.
      this.sessions.clear();
      this.log(first ? 'PIN set' : 'PIN changed');
      this.notify(first ? 'alert.pinSet' : 'alert.pinChanged', {}, 'debug');
      return { ok: true, code: 'pinSaved', token: openSession(this.sessions, Date.now()) };
    });
  }

  removePin(body) {
    return this.serial(async () => {
      if (!this.pinRecord) return { ok: true, code: 'open' };
      if (!this.allowed((body || {}).token)) return { ok: false, code: 'needUnlock' };
      this.pinRecord = null;
      this.writeGuarded(KEYS.pin, null);
      this.sessions.clear();
      this.log('PIN removed');
      this.notify('alert.pinRemoved', {}, 'always');
      return { ok: true, code: 'pinRemoved' };
    });
  }

  deviceAction(body) {
    return this.serial(async () => {
      const { token, mac, action } = body || {};
      if (!this.allowed(token)) return { ok: false, code: 'needUnlock' };
      const code = applyDeviceAction(this.store, mac, action, Date.now());
      if (code !== 'ok') return { ok: false, code };
      this.writeGuarded(KEYS.devices, this.store);
      this.saveNow = false;
      this.saveLater = false;
      this.log(`device ${action}`);
      this.notify(`alert.action.${action}`, { mac: String(mac).toLowerCase().replace(/-/g, ':') }, 'debug');
      return { ok: true, code: 'done' };
    });
  }

  setConfig(body) {
    return this.serial(async () => {
      const { token, config } = body || {};
      if (!this.allowed(token)) return { ok: false, code: 'needUnlock' };
      const clean = checkConfig(config);
      if (!clean) return { ok: false, code: 'invalid' };
      const before = this.config.silenceMinutes;
      this.config = clean;
      this.writeGuarded(KEYS.config, this.config);
      this.log('settings changed');
      if (clean.silenceMinutes > before) {
        // A weaker alarm must never pass unseen.
        const time = (m) => this.homey.__(`settings.silenceTime.${m}`);
        this.notify('alert.silenceRaised', { from: time(before), to: time(clean.silenceMinutes) }, 'always');
      } else {
        this.notify('alert.configChanged', {}, 'debug');
      }
      this.checkSilence();
      return { ok: true, code: 'done' };
    });
  }

  // ── Shutdown ────────────────────────────────────────────────────────────────

  closeSocket() {
    this.listening = false;
    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    try { sock.close(); } catch (e) { /* already closed */ }
  }

  async onUninit() {
    if (this.saveTimer) this.homey.clearInterval(this.saveTimer);
    if (this.holdTimer) this.homey.clearTimeout(this.holdTimer);
    if (this.onSettingChange) {
      this.homey.settings.off('set', this.onSettingChange);
      this.homey.settings.off('unset', this.onSettingChange);
    }
    this.save(true);
    this.closeSocket();
  }

}

module.exports = YahlaApp;
