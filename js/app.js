// =====================================================================
// app.js — interfaccia: schermate, sessione guidata, storico, impostazioni.
// Architettura semplice: uno stato in memoria (state = dati salvati,
// run = sessione in corso, ui = schermata attuale), una funzione render()
// che ridisegna la schermata e un unico gestore di tocchi (data-act).
// =====================================================================
import * as L from './logic.js';
import * as S from './store.js';
import * as F from './feedback.js';
import { lineChart, multiLineChart } from './charts.js';

const $app = document.getElementById('app');
const now = () => Date.now();

let state = S.loadState(now());
// Sessione in corso: { session, steps, idx, timer, hollow, painStopped, flags,
//   rest (timer di recupero boulder), projIdx (progetto aperto in A), volLevel (livello in B) }
let run = L.migrateRun(S.loadRun());
let ui = { screen: run ? 'session' : 'home', detailId: null, modal: null, toast: null, histFilter: 'all' };

F.setFeedbackOptions({ vibration: state.settings.vibration });
S.requestPersistence();
if (run) F.keepScreenOn(true);

// ----------------------------- utilità -----------------------------
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function persist() {
  if (!S.saveState(state)) toast('⚠️ Salvataggio non riuscito: spazio pieno?');
}
function persistRun() { S.saveRun(run); }
function fmtDate(ts, opts = { weekday: 'short', day: 'numeric', month: 'short' }) {
  return new Date(ts).toLocaleDateString('it-IT', opts);
}
function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}
function toast(msg) {
  ui.toast = msg;
  render();
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { ui.toast = null; render(); }, 2600);
}
function modal(title, text, buttons) {
  ui.modal = { title, text, buttons };
  render();
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// =====================================================================
// SESSIONE GUIDATA
// =====================================================================
const step = () => run?.steps[run.idx];

// type: 'A' | 'B' (in settimana di scarico sempre 'S')
function startSession(type) {
  if (L.deloadStatus(state, now()).active) type = 'S';
  run = {
    session: L.newSession(state, now(), { type }),
    steps: L.buildSteps(state.settings, { type }),
    idx: 0,
    timer: null,
    hollow: null,
    painStopped: false,
    flags: {},
    rest: null,
    projIdx: 0,
    volLevel: state.settings.volumeLevel,
  };
  ui.screen = 'session';
  F.keepScreenOn(true);
  enterStep(0);
  render();
}

// Entra in un passo. startAt permette di "recuperare" esattamente i tempi
// quando l'app torna in primo piano dopo un periodo in background.
function enterStep(idx, startAt = now()) {
  run.idx = clamp(idx, 0, run.steps.length - 1);
  const st = step();
  run.timer = st.durationMs ? L.createTimer(st.durationMs, startAt) : null;
  run.hollow = null;
  run.flags = {};
  persistRun();
}

// Registra i dati quando un passo automatico finisce da solo.
function onAutoEnd(st) {
  const s = run.session;
  const n = run.steps.filter(x => x.kind === 'hang').length;
  if (st.kind === 'hangCountdown') {
    F.vibrate('go');
    F.notify(`Sospensione ${st.rep + 1}/${n}`, 'VAI! Appeso.');
  } else if (st.kind === 'hang') {
    const r = s.hang.reps[st.rep];
    r.heldS = r.targetS;
    r.done = true;
    F.vibrate('end');
    F.notify('Fine sospensione', 'Recupero: inserisci l\'RPE.');
  } else if (st.kind === 'hangRest') {
    F.vibrate('done');
    F.notify('Fine recupero', 'Preparati alla prossima sospensione.');
  } else if (st.kind === 'hangSetCountdown') {
    F.vibrate('go');
    F.notify(`Serie ${st.set + 1}/${setCount()}`, 'VAI! Appeso.');
  } else if (st.kind === 'hangOn') {
    // Fine di una ripetizione: se è l'ultima, la serie è completa.
    const n = run.session.hang.repsPerSet;
    if (st.rep === n - 1) {
      const set = s.hang.sets[st.set];
      set.heldReps = n;
      set.done = true;
      F.vibrate('end');
      F.notify('Fine serie', 'Recupero: inserisci l\'RPE.');
    } else {
      F.vibrate('tick');
    }
  } else if (st.kind === 'hangOff') {
    F.vibrate('go');
  } else if (st.kind === 'hangSetRest') {
    F.vibrate('done');
    F.notify('Fine recupero', 'Preparati alla prossima serie.');
  } else if (st.kind === 'bwRest') {
    F.vibrate('done');
    F.notify('Fine recupero', 'Inizia il prossimo giro.');
  }
}

// Ciclo principale: aggiorna i timer a schermo e fa avanzare i passi automatici.
function tick() {
  if (!run || ui.screen !== 'session' || run.painStopped) return;
  let changed = false;
  for (let guard = 0; guard < 100; guard++) {
    const st = step();
    if (!st.auto || !run.timer || !L.timerIsDone(run.timer, now())) break;
    const endAt = L.timerEndAt(run.timer);
    onAutoEnd(st);
    enterStep(run.idx + 1, endAt);
    changed = true;
  }
  // Timer di recupero del boulder (tra tentativi in A, tra blocchi in B).
  if (run.rest && L.timerIsDone(run.rest, now())) {
    run.rest = null;
    persistRun();
    F.vibrate('done');
    F.notify('Recupero finito', run.session.type === 'A' ? 'Pronto per il prossimo tentativo.' : 'Prossimo blocco.');
    changed = true;
  }
  // Passi non automatici (riscaldamento, boulder): avvisi una volta sola.
  const st = step();
  if (run.timer && !st.auto) {
    if (st.kind === 'boulder' && st.mode === undefined && !run.flags.limitDone &&
        L.timerElapsed(run.timer, now()) >= state.settings.boulderLimitMin * L.MIN) {
      run.flags.limitDone = true;
      F.vibrate('tick');
      changed = true;
    }
    if (!run.flags.timeUp && L.timerIsDone(run.timer, now())) {
      run.flags.timeUp = true;
      F.vibrate('done');
      F.notify(st.kind === 'boulder' ? 'Boulder: tempo scaduto' : 'Riscaldamento: tempo scaduto', 'Passa alla fase successiva.');
      changed = true;
    }
  }
  if (changed) render(); else updateClocks();
}
setInterval(tick, 250);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') tick(); });

// Salvataggio di ciò che si è fatto nel passo che si sta lasciando.
function leaveStep() {
  const st = step();
  const s = run.session;
  if (st.kind === 'warmup') s.warmup.done = true;
  if (st.kind === 'boulder') {
    s.boulder.elapsedMs = L.timerElapsed(run.timer, now());
    run.rest = null;
  }
}

function next() {
  leaveStep();
  enterStep(run.idx + 1);
  render();
}

function goToIndex(i) {
  leaveStep();
  enterStep(i);
  render();
}

const idxOf = pred => run.steps.findIndex(pred);
const curProject = () => run.session.boulder.projects[run.projIdx || 0];
const firstAfterHang = () => idxOf(x => x.kind === 'boulder');

function togglePause() {
  if (!run.timer) return;
  run.timer = L.timerIsPaused(run.timer) ? L.resumeTimer(run.timer, now()) : L.pauseTimer(run.timer, now());
  persistRun();
  render();
}

function skip() {
  const st = step();
  if (['hangSetCountdown', 'hangOn', 'hangOff'].includes(st.kind)) {
    // Salta il resto di questa serie (resta "non eseguita") e vai alla successiva.
    const nextSet = idxOf(x => x.kind === 'hangSetCountdown' && x.set > st.set);
    goToIndex(nextSet >= 0 ? nextSet : firstAfterHang());
  } else if (st.kind === 'hangCountdown' || st.kind === 'hang') {
    // Salta questa sospensione (resta "non eseguita") e vai alla successiva.
    const nextRep = idxOf(x => x.kind === 'hangCountdown' && x.rep > st.rep);
    goToIndex(nextRep >= 0 ? nextRep : firstAfterHang());
  } else if (st.kind === 'hangSetup' || st.kind === 'hangConfirm') {
    askSkipHang();
  } else if (st.kind === 'bw') {
    next(); // esercizio non segnato come fatto
  } else {
    next();
  }
}

function repeat() {
  const st = step();
  if (L.isRepeaterStep(st)) {
    // Ripeti la serie corrente dal 3-2-1.
    const set = run.session.hang.sets[st.set];
    set.done = false;
    set.heldReps = null;
    goToIndex(idxOf(x => x.kind === 'hangSetCountdown' && x.set === st.set));
  } else if (['hangCountdown', 'hang', 'hangRest'].includes(st.kind)) {
    // Ripeti la sospensione corrente dal 3-2-1.
    const r = run.session.hang.reps[st.rep];
    r.done = false;
    r.heldS = null;
    goToIndex(idxOf(x => x.kind === 'hangCountdown' && x.rep === st.rep));
  } else if (run.timer) {
    enterStep(run.idx);
    render();
  }
}

// Ceduto prima dei secondi previsti: registra il tempo effettivo.
function failHang() {
  const st = step();
  if (st.kind === 'hangOn' || st.kind === 'hangOff') {
    // Repeaters: contano le ripetizioni tenute fino in fondo, poi si va al recupero della serie.
    const set = run.session.hang.sets[st.set];
    set.heldReps = st.kind === 'hangOn' ? st.rep : st.rep + 1;
    set.done = true;
    F.vibrate('end');
    enterStep(idxOf(x => x.kind === 'hangSetRest' && x.set === st.set));
    render();
    return;
  }
  const r = run.session.hang.reps[st.rep];
  r.heldS = Math.floor(L.timerElapsed(run.timer, now()) / 1000);
  r.done = true;
  F.vibrate('end');
  enterStep(run.idx + 1);
  render();
}

// "Salta hangboard oggi": con conferma e annotato nello storico.
function askSkipHang() {
  modal('Saltare l\'hangboard oggi?', 'Si passa direttamente al boulder. L\'evento resta nello storico e questa sessione non conterà per la progressione.', [
    { label: 'Sì, salta hangboard', cls: 'primary', fn: () => {
      state = L.skipHangboard(state, run.session, now());
      persist();
      goToIndex(firstAfterHang());
    } },
    { label: 'Annulla', cls: 'ghost' },
  ]);
}

// Avvia (o fa ripartire) il recupero dopo un tentativo o un blocco.
function startRest() {
  run.rest = L.restTimerFor(state.settings, run.session.type, now());
  F.vibrate('tick');
}

function painPressed() {
  modal('Dolore alle dita?', 'L\'hangboard viene interrotto e l\'evento resta annotato nello storico.', [
    { label: 'Sì, interrompi', cls: 'danger', fn: painStop },
    { label: 'Annulla', cls: 'ghost' },
  ]);
}

function painStop() {
  const s = run.session;
  const st = step();
  const t = now();
  s.pain = true;
  s.painAt = t;
  const hangPending = s.hang && !s.hang.skipped && run.idx <= idxOf(x => (x.kind === 'hangRest' || x.kind === 'hangSetRest') && x.last);
  if (hangPending) s.hang.interrupted = 'pain';
  const phase = phaseOf(st).name.toLowerCase();
  const where = !hangPending ? ''
    : st.set != null ? `, serie ${st.set + 1}` : `, sospensione ${(st.rep ?? 0) + 1}`;
  // L'evento si salva subito, anche se poi la sessione venisse scartata.
  state.events.push({ ts: t, type: 'pain', text: `Dolore alle dita (${phase}${where})` });
  persist();
  leaveStep();
  if (run.timer) run.timer = L.pauseTimer(run.timer, t);
  run.painStopped = true;
  F.vibrate('alert');
  persistRun();
  render();
}

function finishSession() {
  if (step().kind !== 'summary' && !run.painStopped) leaveStep();
  run.session.endedAt = now();
  state.sessions.push(run.session);
  persist();
  run = null;
  persistRun();
  F.keepScreenOn(false);
  ui.screen = 'home';
  toast('✅ Sessione salvata');
}

function discardSession() {
  run = null;
  persistRun();
  F.keepScreenOn(false);
  ui.screen = 'home';
  render();
}

function exitPressed() {
  modal('Uscire dalla sessione?', 'Puoi salvare quanto fatto finora o scartare la sessione.', [
    { label: 'Salva e termina', cls: 'primary', fn: finishSession },
    { label: 'Scarta sessione', cls: 'danger', fn: () => modal('Scartare davvero?', 'I dati di questa sessione andranno persi.', [
      { label: 'Sì, scarta', cls: 'danger', fn: discardSession },
      { label: 'No', cls: 'ghost' },
    ]) },
    { label: 'Continua l\'allenamento', cls: 'ghost' },
  ]);
}

// =====================================================================
// VISTE DELLA SESSIONE
// =====================================================================
const PHASES = [
  { id: 'warmup', name: 'Riscaldamento' },
  { id: 'hang', name: 'Hangboard' },
  { id: 'boulder', name: 'Boulder' },
  { id: 'bw', name: 'Corpo libero' },
];

function phaseOf(st) {
  if (!st) return { id: 'end', name: 'Fine' };
  if (st.kind === 'warmup') return PHASES[0];
  if (st.kind.startsWith('hang')) return PHASES[1];
  if (st.kind === 'boulder') return PHASES[2];
  if (st.kind === 'bw' || st.kind === 'bwRest') return PHASES[3];
  return { id: 'end', name: 'Fine' };
}

function clockHtml(big = 'xl') {
  return `<div class="clock ${big}" data-clock>${L.formatClock(L.timerRemaining(run.timer, now()))}</div>
    <div class="bar"><div data-bar style="width:${barPct()}%"></div></div>`;
}
function barPct() {
  if (!run?.timer) return 0;
  return (100 * L.timerElapsed(run.timer, now())) / run.timer.durationMs;
}

function viewSession() {
  if (run.painStopped) return viewPainStop();
  const st = step();
  const ph = phaseOf(st);
  const noHang = !run.session.hang;
  const phases = PHASES.filter(p => !(noHang && p.id === 'hang'));
  const phaseIdx = phases.findIndex(p => p.id === ph.id);
  const type = run.session.type;

  const top = `<header class="sbar">
    <button class="icon-btn" data-act="exit" aria-label="Esci">✕</button>
    <span class="type-tag t${type}">${type === 'U' ? '–' : type}</span>
    <div class="phases">${phases.map((p, i) =>
      `<span class="${i < phaseIdx || ph.id === 'end' ? 'past' : i === phaseIdx ? 'cur' : ''}">${p.name}</span>`).join('')}</div>
    <button class="pain-btn" data-act="pain">🩹 Dolore dita</button>
  </header>`;

  let body = '';
  let mode = '';
  switch (st.kind) {
    case 'warmup': body = viewWarmup(); break;
    case 'hangConfirm': body = viewHangConfirm(); break;
    case 'hangSetup': body = viewHangSetup(); break;
    case 'hangCountdown': body = viewCountdown(st); mode = 'countdown'; break;
    case 'hang': body = viewHang(st); mode = 'hang'; break;
    case 'hangRest': body = viewHangRest(st); mode = st.last ? '' : 'rest'; break;
    case 'hangSetCountdown': body = viewSetCountdown(st); mode = 'countdown'; break;
    case 'hangOn': body = viewHangOn(st); mode = 'hang'; break;
    case 'hangOff': body = viewHangOff(st); mode = 'rest'; break;
    case 'hangSetRest': body = viewSetRest(st); mode = st.last ? '' : 'rest'; break;
    case 'boulder':
      body = st.mode === 'project' ? viewBoulderProject() : st.mode === 'volume' ? viewBoulderVolume() : viewBoulder();
      break;
    case 'bw': body = viewBw(st); break;
    case 'bwRest': body = viewBwRest(st); mode = 'rest'; break;
    case 'summary': body = viewSummary(); break;
  }

  // Pulsanti di controllo comuni
  const ctrls = [];
  if (run.timer && st.kind !== 'hangCountdown' && st.kind !== 'hangSetCountdown') {
    ctrls.push(`<button class="ctrl" data-act="pause">${L.timerIsPaused(run.timer) ? '▶ Riprendi' : '⏸ Pausa'}</button>`);
  }
  if (run.timer || ['hangCountdown', 'hang', 'hangRest'].includes(st.kind) || L.isRepeaterStep(st)) {
    ctrls.push(`<button class="ctrl" data-act="repeat">↺ Ripeti</button>`);
  }
  if (!['summary', 'hangConfirm'].includes(st.kind)) {
    ctrls.push(`<button class="ctrl" data-act="skip">⏭ Salta</button>`);
  }
  const controls = ctrls.length ? `<footer class="controls">${ctrls.join('')}</footer>` : '';

  return `<div class="session mode-${mode}">${top}<main class="sbody">${body}</main>${controls}</div>`;
}

function viewWarmup() {
  const s = state.settings;
  const checks = run.session.warmup.checks;
  const type = run.session.type;
  const items = L.warmupItems(s, type);
  return `<h1 class="step-title">Riscaldamento</h1>
    <p class="muted center">Mobilità + ${s.warmupBlocks} blocchi facili progressivi${type === 'A' ? ` + 1–2 di livello ${s.volumeLevel}` : ''}</p>
    ${clockHtml('lg')}
    <div class="checklist">${items.map((t, i) =>
      `<button class="check ${checks[i] ? 'on' : ''}" data-act="check" data-i="${i}"><span class="box">${checks[i] ? '✓' : ''}</span>${esc(t)}</button>`).join('')}
    </div>
    <button class="cta" data-act="next">Riscaldamento fatto →</button>`;
}

function viewHangConfirm() {
  return `<div class="center-block">
    <div class="big-emoji">🔥</div>
    <h1 class="step-title">Riscaldamento completato?</h1>
    <p class="muted center">Le dita devono essere calde prima ${run.session.hang?.protocol === 'repeaters' ? 'dei repeaters' : 'delle Max Hangs'}.</p>
    <button class="cta" data-act="confirmWarm">Sì, iniziamo</button>
    <button class="cta ghost" data-act="backWarm">No, torna al riscaldamento</button>
    ${run.session.type === 'A' ? '<button class="cta ghost" data-act="skipHang">Salta hangboard oggi</button>' : ''}
  </div>`;
}

function loadLabel(kg) {
  if (!kg) return 'Peso corporeo';
  return kg > 0 ? `Zavorra +${kg} kg` : `Alleggerimento −${Math.abs(kg)} kg`;
}

function viewHangSetup() {
  const h = run.session.hang;
  const s = state.settings;
  const grips = ['Half crimp', 'Open hand', 'Full crimp'];
  const rep = h.protocol === 'repeaters';
  const title = rep ? 'Hangboard · Repeaters' : 'Hangboard · Max Hangs';
  const plan = rep
    ? `${setCount()} serie × ${h.repsPerSet} ripetizioni · ${h.onSec} s appeso / ${h.offSec} s riposo · recupero ${L.formatClock(s.repSetRestSec * 1000)} tra le serie`
    : `${hangCount()} × ${s.hangSec} s · recupero ${L.formatClock(s.hangRestSec * 1000)}`;
  const target = rep
    ? `🎯 Target RPE ≈ ${s.rpeTarget} a fine serie: l'ultima ripetizione è dura ma la tieni tutta. Se cedi presto, alleggerisci.`
    : `🎯 Target RPE ≈ ${s.rpeTarget}: alla fine dei ${s.hangSec} s dovresti poter tenere ancora 2–3 s.`;
  return `<h1 class="step-title">${title}</h1>
    <p class="muted center">${plan}</p>
    <div class="setup-row">
      <div class="label">Tacca</div>
      <div class="stepper">
        <button data-act="hangEdge" data-d="-1">−</button>
        <div class="val">${h.edgeMm}<small> mm</small></div>
        <button data-act="hangEdge" data-d="1">+</button>
      </div>
    </div>
    <div class="setup-row">
      <div class="label">Presa</div>
      <div class="chips">${grips.map(g => `<button class="chip ${h.grip === g ? 'on' : ''}" data-act="hangGrip" data-v="${g}">${g}</button>`).join('')}</div>
    </div>
    <div class="setup-row">
      <div class="label">Carico · ${esc(loadLabel(h.addedKg))}</div>
      <div class="stepper">
        <button data-act="hangLoad" data-d="-0.5">−</button>
        <div class="val">${h.addedKg > 0 ? '+' : ''}${h.addedKg}<small> kg</small></div>
        <button data-act="hangLoad" data-d="0.5">+</button>
      </div>
      <p class="hint">Totale ${L.round1(h.bodyKg + h.addedKg)} kg (peso corporeo ${h.bodyKg} kg). Le modifiche valgono per oggi; per renderle fisse usa Impostazioni.</p>
    </div>
    <div class="note">${target}</div>
    <button class="cta" data-act="next">${rep ? 'Inizia repeaters →' : 'Inizia sospensioni →'}</button>
    ${run.session.type === 'A' ? '<button class="cta ghost" data-act="skipHang">Salta hangboard oggi</button>' : ''}`;
}

function hangCount() { return run.steps.filter(x => x.kind === 'hang').length; }
function setCount() { return run.steps.filter(x => x.kind === 'hangSetCountdown').length; }

// ---------------------- Repeaters (Sessione B) ----------------------
// Puntini delle ripetizioni della serie: fatte, in corso, da fare.
function repDots(st, n) {
  return `<div class="rep-dots">${Array.from({ length: n }, (_, i) =>
    `<span class="${i < st.rep || (i === st.rep && st.kind === 'hangOff') ? 'done' : i === st.rep ? 'cur' : ''}"></span>`).join('')}</div>`;
}

function viewSetCountdown(st) {
  const h = run.session.hang;
  const sec = Math.ceil(L.timerRemaining(run.timer, now()) / 1000);
  return `<div class="center-block">
    <div class="rep-label">Serie ${st.set + 1}/${setCount()} · ${h.repsPerSet} × ${h.onSec}/${h.offSec} s</div>
    <div class="clock xxl" data-clock data-secs>${sec}</div>
    <div class="phase-word">Preparati</div>
  </div>`;
}

function viewHangOn(st) {
  const h = run.session.hang;
  const sec = Math.ceil(L.timerRemaining(run.timer, now()) / 1000);
  return `<div class="center-block">
    <div class="rep-label">Serie ${st.set + 1}/${setCount()} · ripetizione ${st.rep + 1}/${h.repsPerSet} · ${h.edgeMm} mm · ${esc(loadLabel(h.addedKg))}</div>
    <div class="clock xxl" data-clock data-secs>${sec}</div>
    <div class="phase-word">APPESO</div>
    ${repDots(st, h.repsPerSet)}
    ${L.timerIsPaused(run.timer) ? '<p class="center">In pausa</p>' : ''}
    <button class="cta ghost" data-act="failHang">Ceduto</button>
  </div>`;
}

function viewHangOff(st) {
  const h = run.session.hang;
  const sec = Math.ceil(L.timerRemaining(run.timer, now()) / 1000);
  return `<div class="center-block">
    <div class="rep-label">Serie ${st.set + 1}/${setCount()} · prossima ripetizione ${st.rep + 2}/${h.repsPerSet}</div>
    <div class="clock xxl" data-clock data-secs>${sec}</div>
    <div class="phase-word">MOLLA</div>
    ${repDots(st, h.repsPerSet)}
    ${L.timerIsPaused(run.timer) ? '<p class="center">In pausa</p>' : ''}
    <button class="cta ghost" data-act="failHang">Non riparto: serie finita</button>
  </div>`;
}

function viewSetRest(st) {
  const h = run.session.hang;
  const x = h.sets[st.set];
  const s = state.settings;
  const held = L.setHeldReps(h, x);
  const rpeBtns = Array.from({ length: 10 }, (_, i) => i + 1).map(v =>
    `<button class="rpe ${x.rpe === v ? 'on' : ''} ${v === s.rpeTarget ? 'target' : ''}" data-act="rpe" data-v="${v}">${v}</button>`).join('');
  return `<div class="rep-label center">Serie ${st.set + 1}/${setCount()} · registrazione</div>
    ${st.last ? '' : `<div class="rest-label">Recupero tra le serie</div>${clockHtml('lg')}`}
    <div class="setup-row">
      <div class="label">Ripetizioni tenute ${held >= h.repsPerSet ? '✓ tutte' : '⚠ ceduto'}</div>
      <div class="stepper">
        <button data-act="setHeld" data-d="-1">−</button>
        <div class="val">${held}<small> / ${h.repsPerSet}</small></div>
        <button data-act="setHeld" data-d="1">+</button>
      </div>
    </div>
    <div class="setup-row">
      <div class="label">RPE · sforzo percepito a fine serie</div>
      <div class="rpe-grid">${rpeBtns}</div>
      <p class="hint">Target ≈ ${s.rpeTarget}: ultima ripetizione dura ma tenuta tutta.</p>
    </div>
    ${st.last ? '<button class="cta" data-act="next">Concludi hangboard →</button>' : ''}`;
}

function viewCountdown(st) {
  const sec = Math.ceil(L.timerRemaining(run.timer, now()) / 1000);
  return `<div class="center-block">
    <div class="rep-label">Sospensione ${st.rep + 1}/${hangCount()}</div>
    <div class="clock xxl" data-clock data-secs>${sec}</div>
    <div class="phase-word">Preparati</div>
  </div>`;
}

function viewHang(st) {
  const h = run.session.hang;
  const sec = Math.ceil(L.timerRemaining(run.timer, now()) / 1000);
  return `<div class="center-block">
    <div class="rep-label">Sospensione ${st.rep + 1}/${hangCount()} · ${h.edgeMm} mm · ${esc(loadLabel(h.addedKg))}</div>
    <div class="clock xxl" data-clock data-secs>${sec}</div>
    <div class="phase-word">APPESO</div>
    ${L.timerIsPaused(run.timer) ? '<p class="center">In pausa</p>' : ''}
    <button class="cta ghost" data-act="failHang">Ceduto prima</button>
  </div>`;
}

function viewHangRest(st) {
  const r = run.session.hang.reps[st.rep];
  const s = state.settings;
  const ok = (r.heldS ?? r.targetS) >= r.targetS;
  const rpeBtns = Array.from({ length: 10 }, (_, i) => i + 1).map(v =>
    `<button class="rpe ${r.rpe === v ? 'on' : ''} ${v === s.rpeTarget ? 'target' : ''}" data-act="rpe" data-v="${v}">${v}</button>`).join('');
  return `<div class="rep-label center">Sospensione ${st.rep + 1}/${hangCount()} · registrazione</div>
    ${st.last ? '' : `<div class="rest-label">Recupero</div>${clockHtml('lg')}`}
    <div class="setup-row">
      <div class="label">Tenuta ${ok ? '✓ completa' : '⚠ ceduto'}</div>
      <div class="stepper">
        <button data-act="held" data-d="-1">−</button>
        <div class="val">${r.heldS ?? r.targetS}<small> / ${r.targetS} s</small></div>
        <button data-act="held" data-d="1">+</button>
      </div>
    </div>
    <div class="setup-row">
      <div class="label">RPE · sforzo percepito</div>
      <div class="rpe-grid">${rpeBtns}</div>
      <p class="hint">Target ≈ ${s.rpeTarget}: margine di 2–3 s prima del cedimento.</p>
    </div>
    ${st.last ? '<button class="cta" data-act="next">Concludi hangboard →</button>' : ''}`;
}

function viewBoulder() {
  const s = state.settings;
  const limitPhase = L.timerElapsed(run.timer, now()) < s.boulderLimitMin * L.MIN;
  const banner = run.session.deload || run.session.type === 'S'
    ? '<div class="note">🌿 Settimana di scarico: solo blocchi facili.</div>'
    : limitPhase
      ? `<div class="note accent">🔥 Primi ${s.boulderLimitMin} min: 2–3 blocchi vicini al tuo limite.</div>`
      : '<div class="note">🧗 Blocchi liberi, a sensazione.</div>';
  return `<h1 class="step-title">Boulder libero</h1>
    ${clockHtml('lg')}
    ${banner}
    <label class="label" for="notes">Note (blocchi tentati/chiusi, grado)</label>
    <textarea id="notes" data-input="notes" rows="4" placeholder="es. 6b chiuso al 3° tentativo, 6c lavorato">${esc(run.session.boulder.notes)}</textarea>
    <button class="cta" data-act="next">Boulder finito →</button>`;
}

// Riquadro del recupero tra tentativi/blocchi (timer secondario).
function restPanelHtml(labelIdle) {
  if (!run.rest) return `<div class="rest-panel idle">${labelIdle}</div>`;
  return `<div class="rest-panel">
    <div><small>Recupero</small><div class="rest-clock" data-rest>${L.formatClock(L.timerRemaining(run.rest, now()))}</div></div>
    <button class="btn ghost" data-act="restStop">Salta recupero</button>
  </div>`;
}

// Selettore di livello: il livello di riferimento e quelli vicini (scala 1–7).
function levelChips(current, ref, act) {
  const opts = [ref - 1, ref, ref + 1].filter(l => l >= L.LEVEL_MIN && l <= L.LEVEL_MAX);
  return `<div class="chips">${opts.map(l =>
    `<button class="chip ${l === current ? 'on' : ''}" data-act="${act}" data-v="${l}">Liv. ${l}</button>`).join('')}</div>`;
}

// ---------------------- Sessione A: boulder al limite ----------------------
function viewBoulderProject() {
  const s = state.settings;
  const b = run.session.boulder;
  if (!b.projects.length) b.projects.push(L.newProject(s));
  run.projIdx = clamp(run.projIdx || 0, 0, b.projects.length - 1);
  const p = b.projects[run.projIdx];
  const tabs = b.projects.map((x, i) =>
    `<button class="tab ${i === run.projIdx ? 'on' : ''}" data-act="projTab" data-i="${i}">Progetto ${i + 1}${x.outcome === 'sent' ? ' ✓' : ''}</button>`).join('');
  return `<h1 class="step-title">Boulder al limite</h1>
    <p class="muted center">2 progetti di livello ${s.projectLevel} (massimo ${s.projectMax}) · ${s.boulderAMin} min</p>
    ${clockHtml('md')}
    <div class="note accent">📉 Smetti quando i tentativi peggiorano invece di migliorare.</div>
    ${restPanelHtml(`Dopo ogni tentativo tocca il pulsante: parte il recupero di ${L.formatClock(s.attemptRestSec * 1000)}.`)}
    <div class="tabs">${tabs}<button class="tab add" data-act="projAdd">+ Progetto</button></div>
    <div class="card project">
      <div class="label">Livello</div>
      ${levelChips(p.level, s.projectLevel, 'projLevel')}
      <button class="big-action attempt" data-act="attempt">
        <span>Tentativo fatto</span><b>${p.attempts}</b><small>avvia recupero</small>
      </button>
      <div class="row-mini"><button class="btn ghost" data-act="attemptMinus">−1 tentativo</button></div>
      <div class="label">Esito</div>
      <div class="chips">${Object.entries(L.OUTCOMES).map(([k, v]) =>
        `<button class="chip ${p.outcome === k ? 'on' : ''} out-${k}" data-act="projOutcome" data-v="${k}">${v}</button>`).join('')}</div>
      <div class="label">Stile</div>
      <div class="chips wrap">${L.STYLES.map(st =>
        `<button class="chip ${p.style === st ? 'on' : ''}" data-act="projStyle" data-v="${st}">${st}</button>`).join('')}</div>
      <label class="label" for="pnotes">Note progetto</label>
      <textarea id="pnotes" data-input="projNotes" rows="2" placeholder="es. movimento chiave al 3° appiglio">${esc(p.notes)}</textarea>
    </div>
    <button class="cta" data-act="next">Boulder finito →</button>`;
}

// ---------------------- Sessione B: boulder a volume ----------------------
function viewBoulderVolume() {
  const s = state.settings;
  const v = L.volumeStats(run.session);
  const prog = L.volumeProgress(run.session, s);
  const lvl = run.volLevel ?? s.volumeLevel;
  const easier = Math.max(L.LEVEL_MIN, s.volumeLevel - 1);
  return `<h1 class="step-title">Boulder a volume</h1>
    <p class="muted center">Obiettivo <b>${s.volumeTarget} blocchi</b> di livello ${s.volumeLevel} (da ${s.volumeTargetMin} a ${s.volumeTargetMax})</p>
    ${clockHtml('md')}
    <div class="vol-count">
      <div><b>${v.total}</b><small>di ${s.volumeTarget}</small></div>
      <div class="ok"><b>${v.sent}</b><small>chiusi</small></div>
      <div class="ko"><b>${v.notSent}</b><small>non chiusi</small></div>
    </div>
    <div class="bar target ${prog.reachedTarget ? 'reached' : ''}"><div style="width:${prog.pct}%"></div>
      <span style="left:${prog.targetPct}%"></span></div>
    ${prog.reachedMax ? `<div class="note accent">✋ ${s.volumeTargetMax} blocchi: volume completo, non serve aggiungerne altri.</div>`
      : prog.reachedTarget ? '<div class="note">🎯 Obiettivo raggiunto: puoi chiudere qui o continuare se la qualità resta buona.</div>' : ''}
    ${restPanelHtml(`Ogni +1 avvia il recupero di ${L.formatClock(s.volumeRestSec * 1000)}.`)}
    <div class="label">Livello del prossimo blocco</div>
    ${levelChips(lvl, s.volumeLevel, 'volLevel')}
    <div class="vol-btns">
      <button class="big-action sent" data-act="volAdd" data-sent="1">+1 chiuso</button>
      <button class="big-action notsent" data-act="volAdd" data-sent="0">+1 non chiuso</button>
    </div>
    <button class="btn ghost wide" data-act="volUndo" ${v.total ? '' : 'disabled'}>↶ Annulla ultimo</button>
    <div class="note">😮‍💨 Se cadi per stanchezza e non per difficoltà, scendi a livello ${easier}.</div>
    <button class="cta" data-act="next">Boulder finito →</button>`;
}

function viewBw(st) {
  const e = run.session.bodyweight.rounds[st.round][st.exIndex];
  // L'esercizio si ricava dall'id salvato: una sessione rimasta in corso col vecchio ordine resta coerente
  const ex = L.bwExercise(e.id) || L.bwExercisesFor(run.session.type)[st.exIndex];
  const isTime = ex.unit === 's';
  const stopwatch = isTime ? `<div class="stopwatch">
      ${run.hollow
        ? `<div class="clock lg" data-stopwatch>${Math.floor((now() - run.hollow.startedAt) / 1000)} s</div>
           <button class="cta" data-act="hollowStop">■ Stop</button>`
        : '<button class="cta secondary" data-act="hollowStart">▶ Avvia cronometro</button>'}
    </div>` : '';
  const load = ex.loadable ? `<div class="setup-row">
      <div class="label">Carico</div>
      <div class="stepper small">
        <button data-act="bwLoad" data-d="-1">−</button>
        <div class="val">${e.loadKg ? `${e.loadKg > 0 ? '+' : ''}${e.loadKg}<small> kg</small>` : '<small>nessuno</small>'}</div>
        <button data-act="bwLoad" data-d="1">+</button>
      </div>
    </div>` : '';
  return `<div class="rep-label center">Giro ${st.round + 1}/${state.settings.bwRounds} · esercizio ${st.exIndex + 1}/${run.session.bodyweight.rounds[st.round].length}</div>
    <h1 class="step-title">${esc(ex.name)}</h1>
    <p class="muted center">Obiettivo ${ex.min}–${ex.max} ${ex.unit}</p>
    ${ex.tip ? `<div class="note">${esc(ex.tip)}</div>` : ''}
    ${stopwatch}
    <div class="stepper huge">
      <button data-act="bwVal" data-d="-1">−</button>
      <div class="val">${e.value}<small> ${ex.unit}</small></div>
      <button data-act="bwVal" data-d="1">+</button>
    </div>
    ${load}
    <button class="cta" data-act="bwDone">Fatto ✓</button>`;
}

function viewBwRest(st) {
  const nextEx = L.bwExercise(run.session.bodyweight.rounds[st.round + 1]?.[0]?.id) || L.bwExercisesFor(run.session.type)[0];
  return `<div class="center-block">
    <div class="rest-label">Recupero tra i giri</div>
    ${clockHtml('xl')}
    <p class="muted center">Prossimo: giro ${st.round + 2}/${state.settings.bwRounds} · ${esc(nextEx.name)}</p>
  </div>`;
}

function typeBadge(type) {
  const t = L.SESSION_TYPES[type] || L.SESSION_TYPES.U;
  return `<span class="badge type t${t.id}">${t.id === 'S' ? '🌿 ' : ''}${esc(t.short)}</span>`;
}

function boulderSummaryHtml(s) {
  const b = s.boulder || {};
  const out = [];
  if (b.projects?.length) {
    const ps = L.projectStats(s);
    out.push(`<p class="hint">${ps.projects} progett${ps.projects === 1 ? 'o' : 'i'} · ${ps.attempts} tentativi · ${ps.sends} chius${ps.sends === 1 ? 'o' : 'i'}</p>`);
    out.push(`<ul class="proj-list">${b.projects.map((p, i) => `<li>
      <b>P${i + 1} · liv. ${p.level}</b>${p.style ? ` · ${esc(p.style)}` : ''} · ${p.attempts} tent.
      <span class="out out-${p.outcome || 'none'}">${p.outcome ? L.OUTCOMES[p.outcome] : 'esito n.d.'}</span>
      ${p.notes ? `<small>${esc(p.notes)}</small>` : ''}</li>`).join('')}</ul>`);
  }
  if (b.log?.length) {
    const v = L.volumeStats(s);
    const lv = Object.keys(v.byLevel).sort().map(l => `liv. ${l}: ${v.byLevel[l].sent}/${v.byLevel[l].sent + v.byLevel[l].notSent}`).join(' · ');
    out.push(`<p class="hint">${v.total} blocchi · <b>${v.sent} chiusi</b> · ${v.notSent} non chiusi<br>${lv}</p>`);
  }
  return out.join('');
}

function sessionSummaryHtml(s) {
  const parts = [];
  parts.push(`<div class="chips-row">${typeBadge(s.type)}${s.pain ? '<span class="badge danger">🩹 Dolore alle dita</span>' : ''}</div>`);
  parts.push(`<div class="sum-row"><b>Riscaldamento</b><span>${s.warmup?.done ? '✓ completato' : '—'}</span></div>`);
  if (s.hang) {
    const st = L.hangStats(s);
    const h = s.hang;
    const hName = `Hangboard · ${L.HANG_PROTOCOLS[L.hangProtocol(s)]}`;
    if (h.skipped) parts.push(`<div class="sum-row"><b>${hName}</b><span>saltato${h.skipReason ? ' per scelta' : ''}</span></div>`);
    else if (L.hangProtocol(s) === 'repeaters') {
      const rs = L.repeaterStats(s);
      parts.push(`<div class="sum-row"><b>${hName}</b><span>${h.edgeMm} mm ${esc(h.grip)} · ${esc(loadLabel(h.addedKg))}${h.interrupted ? ' · interrotto' : ''}</span></div>`);
      parts.push(`<div class="reps">${h.sets.map((x, i) => {
        const held = L.setHeldReps(h, x);
        return `<div class="rep ${!x.done ? 'skip' : held < h.repsPerSet ? 'fail' : ''}"><small>S${i + 1}</small>${x.done ? `${held}/${h.repsPerSet}` : '—'}<small>${x.done ? `RPE ${x.rpe}` : ''}</small></div>`;
      }).join('')}</div>`);
      if (rs) parts.push(`<p class="hint">${h.onSec} s / ${h.offSec} s · RPE medio ${L.round1(rs.avgRpe)} · ${rs.completedSets}/${rs.planned} serie complete · ${rs.totalReps} ripetizioni</p>`);
    } else {
      parts.push(`<div class="sum-row"><b>${hName}</b><span>${s.hang.edgeMm} mm ${esc(s.hang.grip)} · ${esc(loadLabel(s.hang.addedKg))}${s.hang.interrupted ? ' · interrotto' : ''}</span></div>`);
      parts.push(`<div class="reps">${s.hang.reps.map((r, i) =>
        `<div class="rep ${!r.done ? 'skip' : (r.heldS ?? r.targetS) < r.targetS ? 'fail' : ''}"><small>#${i + 1}</small>${r.done ? `${r.heldS ?? r.targetS}s` : '—'}<small>${r.done ? `RPE ${r.rpe}` : ''}</small></div>`).join('')}</div>`);
      if (st) parts.push(`<p class="hint">RPE medio ${L.round1(st.avgRpe)} · ${st.completed}/${st.planned} tenute complete</p>`);
    }
  }
  const bMode = L.boulderMode(s.type);
  const bName = bMode === 'project' ? 'Boulder al limite' : bMode === 'volume' ? 'Boulder a volume' : 'Boulder';
  parts.push(`<div class="sum-row"><b>${bName}</b><span>${Math.round((s.boulder?.elapsedMs || 0) / L.MIN)} min</span></div>`);
  parts.push(boulderSummaryHtml(s));
  if (s.boulder?.notes) parts.push(`<p class="notes">${esc(s.boulder.notes)}</p>`);
  const rounds = s.bodyweight?.rounds || [];
  parts.push(`<table class="bw-table"><tr><th></th>${rounds.map((_, i) => `<th>G${i + 1}</th>`).join('')}</tr>
    ${L.bwExercisesOf(s).map(ex => `<tr><td>${esc(ex.name)}</td>${rounds.map(r => {
      const e = r.find(x => x.id === ex.id); // per id: vale anche per le sessioni col vecchio ordine
      return `<td>${e?.done ? `${e.value}${e.loadKg ? `<small>${e.loadKg > 0 ? '+' : ''}${e.loadKg}kg</small>` : ''}` : '—'}</td>`;
    }).join('')}</tr>`).join('')}</table>`);
  return parts.join('');
}

function viewSummary() {
  return `<h1 class="step-title">Sessione completata 💪</h1>
    <div class="card">${sessionSummaryHtml(run.session)}</div>
    <button class="cta" data-act="finish">Salva sessione</button>`;
}

function viewPainStop() {
  return `<div class="session"><main class="sbody"><div class="center-block">
    <div class="big-emoji">🩹</div>
    <h1 class="step-title">Hangboard interrotto</h1>
    <p class="center">Evento annotato nello storico. Oggi niente carichi sulle dita: se il dolore persiste, fermati e valuta un consulto.</p>
    <button class="cta" data-act="finish">Termina e salva</button>
    <button class="cta ghost" data-act="painContinue">Continua solo con corpo libero</button>
  </div></main></div>`;
}

// Aggiorna solo i numeri dei timer (senza ridisegnare: non perde il focus sulle note).
function updateClocks() {
  if (!run || ui.screen !== 'session') return;
  const rem = L.timerRemaining(run.timer, now());
  $app.querySelectorAll('[data-clock]').forEach(el => {
    el.textContent = el.hasAttribute('data-secs') ? Math.ceil(rem / 1000) : L.formatClock(rem);
  });
  $app.querySelectorAll('[data-bar]').forEach(el => { el.style.width = `${barPct()}%`; });
  if (run.hollow) {
    const el = $app.querySelector('[data-stopwatch]');
    if (el) el.textContent = `${Math.floor((now() - run.hollow.startedAt) / 1000)} s`;
  }
  if (run.rest) {
    const el = $app.querySelector('[data-rest]');
    if (el) el.textContent = L.formatClock(L.timerRemaining(run.rest, now()));
  }
}

// =====================================================================
// HOME
// =====================================================================
function viewHome() {
  const s = state.settings;
  const t = now();
  const dl = L.deloadStatus(state, t);
  const progs = [L.progressionSuggestion(state, t), L.repeaterSuggestion(state, t)].filter(Boolean);
  const last = state.sessions[state.sessions.length - 1];
  const cards = [];

  if (dl.active) {
    cards.push(`<div class="card deload"><h3>🌿 Settimana di scarico</h3>
      <p>Fino a ${fmtDate(dl.until)}: niente hangboard, solo boulder facile e corpo libero.</p>
      <button class="btn ghost" data-act="endDeload">Termina scarico ora</button></div>`);
  } else if (dl.propose) {
    cards.push(`<div class="card deload"><h3>🌿 Settimana di scarico?</h3>
      <p>Sono passate ${Math.floor(dl.weeks)} settimane dall'ultimo scarico${dl.overdue ? ' (consigliato ogni 6–8)' : ''}. Una settimana senza hangboard, solo boulder facile.</p>
      <div class="row"><button class="btn primary" data-act="startDeload">Inizia scarico</button>
      <button class="btn ghost" data-act="snoozeDeload">Più avanti</button></div></div>`);
  }

  for (const prog of progs) {
    const rep = prog.target === 'rep';
    const name = rep ? 'Repeaters' : 'Max Hangs';
    const btn = o => {
      const label = o.type === 'load' ? `Carico ${esc(L.fmtKg(o.fromKg))} → ${esc(L.fmtKg(o.toKg))} <small>(+${o.pct}%)</small>`
        : o.type === 'edge' ? `Tacca ${o.fromMm} → ${o.toMm} mm`
          : `Serie ${o.fromSets} → ${o.toSets}`;
      return `<button class="btn primary" data-act="applyProg" data-target="${prog.target}" data-type="${o.type}">${label}</button>`;
    };
    const intro = prog.options.length > 1
      ? `Scegli <b>una</b> delle due opzioni${rep ? ` (le serie ripartono da ${s.repMinSets})` : ''}:`
      : prog.options[0].type === 'sets' ? 'Aggiungi una serie, con lo stesso carico e la stessa tacca:' : 'Proposta:';
    cards.push(`<div class="card prog"><h3>📈 ${name}: pronto per progredire</h3>
      <p>${Math.floor(prog.weeks)} settimane e ${prog.sessions} sessioni complete con RPE ≤ ${s.rpeTarget}. ${intro}</p>
      <div class="col">
        ${prog.options.map(btn).join('')}
        <button class="btn ghost" data-act="snoozeProg" data-target="${prog.target}">Non ora</button>
      </div></div>`);
  }

  const hero = `<header class="hero">
      <div class="logo">🧗</div>
      <div><h1>Scheda arrampicata</h1>
      <p class="muted">${last ? `Ultima: ${fmtDate(last.date)} · ${esc((L.SESSION_TYPES[last.type] || L.SESSION_TYPES.U).short)}` : 'Nessuna sessione ancora'}</p></div>
    </header>`;
  const common = `<p class="muted small center">Per entrambe: riscaldamento ${s.warmupMin} min · workout finale ${s.bwRounds} giri</p>`;

  // Settimana di scarico: una sola sessione possibile, niente scelta A/B.
  if (dl.active) {
    return `<div class="page">${hero}${cards.join('')}
      <div class="card plan">
        <div class="plan-row"><span>1</span><i class="pl">Riscaldamento</i> <b>${s.warmupMin} min</b></div>
        <div class="plan-row off"><span>2</span><i class="pl">Hangboard</i> <b>non in scarico</b></div>
        <div class="plan-row"><span>3</span><i class="pl">Boulder facile</i> <b>${s.boulderMin} min</b></div>
        <div class="plan-row"><span>4</span><i class="pl">Corpo libero</i> <b>${s.bwRounds} giri</b></div>
      </div>
      <button class="cta start" data-act="start" data-type="S">Inizia sessione di scarico</button>
    </div>`;
  }

  const sug = L.suggestType(state);
  const choice = (type, title, lines) => `<button class="session-pick t${type} ${sug === type ? 'suggested' : ''}" data-act="start" data-type="${type}">
      <span class="pick-head"><span class="type-tag t${type}">${type}</span><b>${title}</b>${sug === type ? '<em>consigliata</em>' : ''}</span>
      <span class="pick-lines">${lines.map(l => `<span>${l}</span>`).join('')}</span>
    </button>`;

  return `<div class="page">${hero}${cards.join('')}
    <h3 class="section">Scegli la sessione di oggi</h3>
    ${choice('A', 'Limite', [
      `Max Hangs ${s.hangRepsA}×${s.hangSec}s · ${s.edgeMm} mm · ${esc(L.fmtKg(s.addedKg))}`,
      `Boulder al limite ${s.boulderAMin} min · 2 progetti liv. ${s.projectLevel} (max ${s.projectMax})`,
      `Workout: trazioni · hollow body · piegamenti · affondi`,
    ])}
    ${choice('B', 'Volume', [
      `Repeaters ${s.repSets}×${s.repReps} (${s.repOnSec}/${s.repOffSec} s) · ${s.repEdgeMm} mm · ${esc(L.fmtKg(s.repAddedKg))}`,
      `Boulder a volume ${s.boulderBMin} min · ${s.volumeTarget} blocchi liv. ${s.volumeLevel}`,
      `Workout: dips · ab roller · rematore anelli · squat`,
    ])}
    ${common}
  </div>`;
}

// =====================================================================
// STORICO
// =====================================================================
function viewHistory() {
  const f = ui.histFilter;
  const all = [...state.sessions].sort((a, b) => a.date - b.date);
  const sessions = f === 'all' ? all : all.filter(s => s.type === f);
  const count = t => all.filter(s => s.type === t).length;
  const filters = [['all', `Tutte (${all.length})`], ['A', `A · Limite (${count('A')})`], ['B', `B · Volume (${count('B')})`]];

  // Grafici specifici dei due tipi
  const bSessions = all.filter(s => s.type === 'B' && s.boulder?.log?.length);
  const volPts = bSessions.map(s => ({ x: s.date, y: L.volumeStats(s).sent }));
  const aSessions = all.filter(s => s.type === 'A' && s.boulder?.projects?.some(p => p.attempts || p.outcome));
  const attPts = aSessions.map(s => ({ x: s.date, y: L.projectStats(s).attempts }));
  const sendPts = aSessions.map(s => ({ x: s.date, y: L.projectStats(s).sends }));

  let prevEdge = null;
  const hangPts = [];
  for (const s of sessions) {
    const st = L.hangStats(s);
    if (!st) continue;
    hangPts.push({ x: s.date, y: st.totalKg, tag: st.edgeMm !== prevEdge ? `${st.edgeMm}mm` : '' });
    prevEdge = st.edgeMm;
  }
  // Repeaters: carico totale; l'etichetta segnala i cambi di tacca o di serie.
  let prevCfg = null;
  const repPts = [];
  for (const s of sessions) {
    const rs = L.repeaterStats(s);
    if (!rs) continue;
    const cfg = `${rs.edgeMm}mm ${rs.planned}×`;
    repPts.push({ x: s.date, y: rs.totalKg, tag: cfg !== prevCfg ? cfg : '' });
    prevCfg = cfg;
  }
  const pullPts = sessions.map(s => ({ x: s.date, y: L.bwTotal(s, 'pullup') })).filter(p => p.y != null);

  const list = [...sessions].reverse().map(s => {
    const st = L.hangStats(s);
    const pull = L.bwTotal(s, 'pullup');
    const chips = [typeBadge(s.type)];
    if (s.pain) chips.push('<span class="badge danger">🩹 dolore</span>');
    if (s.hang?.skipped) chips.push('<span class="badge">hangboard saltato</span>');
    if (st) chips.push(`<span class="badge">${st.edgeMm}mm · ${st.totalKg}kg · RPE ${L.round1(st.avgRpe)}</span>`);
    const rs = L.repeaterStats(s);
    if (rs) chips.push(`<span class="badge">repeaters ${rs.completedSets}/${rs.planned} serie · ${rs.edgeMm}mm · ${rs.totalKg}kg · RPE ${L.round1(rs.avgRpe)}</span>`);
    if (s.type === 'A' && s.boulder?.projects?.length) {
      const ps = L.projectStats(s);
      chips.push(`<span class="badge">progetti ${ps.sends}/${ps.projects} · ${ps.attempts} tent.</span>`);
    }
    if (s.boulder?.log?.length) {
      const v = L.volumeStats(s);
      chips.push(`<span class="badge">blocchi ${v.sent}/${v.total}</span>`);
    }
    if (pull != null) chips.push(`<span class="badge">trazioni ${pull}</span>`);
    const row = L.bwTotal(s, 'ringrow');
    if (row != null) chips.push(`<span class="badge">rematore ${row}</span>`);
    const dips = L.bwTotal(s, 'dips');
    if (dips != null) chips.push(`<span class="badge">dips ${dips}</span>`);
    return `<button class="hist-item t${s.type}" data-act="detail" data-id="${esc(s.id)}">
      <div class="hist-date">${fmtDate(s.date)} <small>${fmtTime(s.date)}</small></div>
      <div class="chips-row">${chips.join('')}</div></button>`;
  }).join('');

  const events = [...state.events].reverse().slice(0, 20).map(e => {
    const icon = { pain: '🩹', progression: '📈', deload: '🌿', skip: '⏭' }[e.type] || '•';
    return `<li><span>${icon}</span><div>${esc(e.text)}<small>${fmtDate(e.ts)}</small></div></li>`;
  }).join('');

  const chartB = f !== 'A' ? `<div class="card"><h3>Sessioni B · blocchi chiusi</h3>${lineChart(volPts, { unit: 'blocchi', color: 'var(--blue)' })}</div>` : '';
  const chartA = f !== 'B' ? `<div class="card"><h3>Sessioni A · progetti</h3>${multiLineChart([
    { name: 'Tentativi', color: 'var(--accent)', points: attPts },
    { name: 'Chiusure', color: 'var(--green)', points: sendPts },
  ], { unit: '', integer: true })}</div>` : '';

  return `<div class="page">
    <h1 class="page-title">Storico</h1>
    <div class="filters">${filters.map(([id, label]) =>
      `<button class="chip ${f === id ? 'on' : ''}" data-act="histFilter" data-v="${id}">${label}</button>`).join('')}</div>
    ${f !== 'B' || hangPts.length ? `<div class="card"><h3>Max Hangs · carico totale (kg)</h3>${lineChart(hangPts, { unit: 'kg' })}</div>` : ''}
    ${f !== 'A' || repPts.length ? `<div class="card"><h3>Repeaters · carico totale (kg)</h3>${lineChart(repPts, { unit: 'kg', color: 'var(--blue)' })}</div>` : ''}
    ${chartA}${chartB}
    <div class="card"><h3>Trazioni · ripetizioni totali</h3>${lineChart(pullPts, { unit: 'rip', color: 'var(--blue)' })}</div>
    ${events && f === 'all' ? `<div class="card"><h3>Eventi</h3><ul class="events">${events}</ul></div>` : ''}
    <h3 class="section">Sessioni (${sessions.length})</h3>
    ${list || '<p class="muted">Nessuna sessione salvata.</p>'}
  </div>`;
}

function viewDetail() {
  const s = state.sessions.find(x => x.id === ui.detailId);
  if (!s) { ui.screen = 'history'; return viewHistory(); }
  const dur = s.endedAt ? Math.round((s.endedAt - s.date) / L.MIN) : null;
  return `<div class="page">
    <button class="back" data-act="nav" data-to="history">← Storico</button>
    <h1 class="page-title">${fmtDate(s.date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</h1>
    <p class="muted">${fmtTime(s.date)}${dur ? ` · ${dur} min` : ''}</p>
    <div class="card">${sessionSummaryHtml(s)}</div>
    <button class="btn danger wide" data-act="deleteSession" data-id="${esc(s.id)}">Elimina sessione</button>
  </div>`;
}

// =====================================================================
// IMPOSTAZIONI
// =====================================================================
const SETTINGS_FORM = [
  ['Generale', [
    ['bodyKg', 'Peso corporeo', 'kg', 0.5],
  ]],
  ['Riscaldamento', [
    ['warmupMin', 'Durata', 'min', 1],
    ['warmupBlocks', 'Blocchi facili', '', 1],
  ]],
  ['Livelli (scala palestra 1–7)', [
    ['volumeLevel', 'Livello volume', '', 1],
    ['projectLevel', 'Livello progetto', '', 1],
  ]],
  ['Sessione A · Limite', [
    ['boulderAMin', 'Boulder al limite', 'min', 1],
    ['attemptRestSec', 'Recupero tra tentativi', 's', 15],
    ['projectMax', 'Progetti massimi per sessione', '', 1],
  ]],
  ['Max Hangs (Sessione A)', [
    ['hangRepsA', 'Sospensioni', '', 1],
    ['hangSec', 'Durata sospensione', 's', 1],
    ['hangRestSec', 'Recupero', 's', 15],
    ['edgeMm', 'Tacca', 'mm', 1],
    ['addedKg', 'Carico (+ zavorra / − alleggerimento)', 'kg', 0.5],
    ['grip', 'Presa', 'text'],
  ]],
  ['Sessione B · Volume', [
    ['boulderBMin', 'Boulder a volume', 'min', 1],
    ['volumeRestSec', 'Recupero tra blocchi', 's', 15],
    ['volumeTarget', 'Obiettivo blocchi', '', 1],
    ['volumeTargetMin', 'Blocchi minimi', '', 1],
    ['volumeTargetMax', 'Blocchi massimi', '', 1],
  ]],
  ['Repeaters (Sessione B)', [
    ['repSets', 'Serie attuali', '', 1],
    ['repMinSets', 'Serie di partenza', '', 1],
    ['repMaxSets', 'Serie massime (poi carico o tacca)', '', 1],
    ['repReps', 'Ripetizioni per serie', '', 1],
    ['repOnSec', 'Appeso', 's', 1],
    ['repOffSec', 'Riposo tra ripetizioni', 's', 1],
    ['repSetRestSec', 'Recupero tra le serie', 's', 15],
    ['repEdgeMm', 'Tacca', 'mm', 1],
    ['repAddedKg', 'Carico (+ zavorra / − alleggerimento)', 'kg', 0.5],
    ['repGrip', 'Presa', 'text'],
  ]],
  ['Hangboard (comune)', [
    ['countdownSec', 'Conto alla rovescia', 's', 1],
    ['rpeTarget', 'RPE target', '', 1],
  ]],
  ['Settimana di scarico', [
    ['boulderMin', 'Boulder facile', 'min', 1],
  ]],
  ['Corpo libero', [
    ['bwRounds', 'Giri', '', 1],
    ['bwRoundRestSec', 'Recupero tra i giri', 's', 15],
  ]],
  ['Progressione e scarico', [
    ['progressionMinWeeks', 'Proponi progressione dopo', 'sett.', 1],
    ['progressionMinSessions', 'Sessioni minime', '', 1],
    ['edgeStepMm', 'Riduzione tacca proposta', 'mm', 1],
    ['minEdgeMm', 'Tacca minima', 'mm', 1],
    ['deloadMinWeeks', 'Scarico ogni (min)', 'sett.', 1],
    ['deloadMaxWeeks', 'Scarico ogni (max)', 'sett.', 1],
  ]],
];

function viewSettings() {
  const s = state.settings;
  const groups = SETTINGS_FORM.map(([title, fields]) => `<div class="card"><h3>${title}</h3>
    ${fields.map(([key, label, unit, stepV]) => unit === 'text'
      ? `<label class="field"><span>${label}</span><span class="inp"><input type="text" data-setting="${key}" value="${esc(s[key])}"></span></label>`
      : `<label class="field">
      <span>${label}</span>
      <span class="inp"><input type="number" inputmode="decimal" step="${stepV}" data-setting="${key}" value="${s[key]}">${unit ? `<em>${unit}</em>` : ''}</span>
    </label>`).join('')}
  </div>`).join('');

  const notif = 'Notification' in window ? Notification.permission : 'unsupported';
  return `<div class="page">
    <h1 class="page-title">Impostazioni</h1>
    <div class="card"><h3>Segnali</h3>
      <label class="toggle"><span>Vibrazione</span><input type="checkbox" data-toggle="vibration" ${s.vibration ? 'checked' : ''}></label>
      ${notif === 'unsupported' ? '' : `<button class="btn ghost wide" data-act="notifPerm" ${notif === 'granted' ? 'disabled' : ''}>${notif === 'granted' ? '🔔 Notifiche attive' : '🔔 Attiva notifiche (schermo bloccato)'}</button>`}
    </div>
    ${groups}
    <div class="card"><h3>Backup dati</h3>
      <p class="hint">I dati sono salvati solo su questo telefono. Esporta un backup ogni tanto.</p>
      <div class="col">
        <button class="btn primary" data-act="exportJSON">Esporta backup JSON</button>
        <button class="btn" data-act="exportCSV">Esporta CSV (foglio di calcolo)</button>
        <label class="btn">Importa da JSON<input type="file" accept=".json,application/json" data-import hidden></label>
        <button class="btn danger" data-act="resetAll">Cancella tutti i dati</button>
      </div>
    </div>
    <p class="muted center small">Scheda arrampicata · v3.0 (Max Hangs + Repeaters)</p>
  </div>`;
}

async function shareOrDownload(filename, text, mime) {
  const file = new File([text], filename, { type: mime });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: filename });
      return;
    }
  } catch (e) {
    if (e.name === 'AbortError') return; // condivisione annullata dall'utente
  }
  // Ripiego: download diretto del file
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

// =====================================================================
// RENDER
// =====================================================================
function nav() {
  const tabs = [['home', '🏠', 'Home'], ['history', '📊', 'Storico'], ['settings', '⚙️', 'Impostazioni']];
  const cur = ui.screen === 'detail' ? 'history' : ui.screen;
  return `<nav class="tabbar">${tabs.map(([id, ic, label]) =>
    `<button class="${cur === id ? 'on' : ''}" data-act="nav" data-to="${id}"><span>${ic}</span>${label}</button>`).join('')}</nav>`;
}

function render() {
  // Conserva lo scroll quando si ridisegna la stessa schermata
  const scroller = $app.querySelector('.page, .sbody');
  const scrollTop = scroller ? scroller.scrollTop : 0;
  const prevScreen = render._screen;

  let html;
  if (ui.screen === 'session' && run) html = viewSession();
  else {
    if (ui.screen === 'session') ui.screen = 'home';
    const views = { home: viewHome, history: viewHistory, detail: viewDetail, settings: viewSettings };
    html = `<div class="shell">${(views[ui.screen] || viewHome)()}${nav()}</div>`;
  }
  if (ui.modal) {
    html += `<div class="overlay"><div class="modal">
      <h2>${esc(ui.modal.title)}</h2><p>${esc(ui.modal.text)}</p>
      ${ui.modal.buttons.map((b, i) => `<button class="btn wide ${b.cls || ''}" data-act="modal" data-i="${i}">${esc(b.label)}</button>`).join('')}
    </div></div>`;
  }
  if (ui.toast) html += `<div class="toast">${esc(ui.toast)}</div>`;

  // Non ridisegnare mentre si scrive nelle note (si perderebbe la tastiera)
  const active = document.activeElement;
  if (active && active.matches?.('textarea[data-input]') && ui.screen === 'session' && !ui.modal) {
    updateClocks();
    return;
  }
  $app.innerHTML = html;
  const key = `${ui.screen}:${run?.idx ?? ''}`;
  if (key === prevScreen) {
    const sc = $app.querySelector('.page, .sbody');
    if (sc) sc.scrollTop = scrollTop;
  }
  render._screen = key;
}

// =====================================================================
// GESTIONE TOCCHI E INPUT
// =====================================================================
const actions = {
  start: el => startSession(el.dataset.type || L.suggestType(state)),
  skipHang: () => askSkipHang(),
  restStop: () => { run.rest = null; persistRun(); render(); },
  // --- boulder A ---
  projTab: el => { run.projIdx = Number(el.dataset.i); persistRun(); render(); },
  projAdd: () => {
    const add = () => {
      run.session.boulder.projects.push(L.newProject(state.settings));
      run.projIdx = run.session.boulder.projects.length - 1;
      persistRun(); render();
    };
    if (!L.projectLimitReached(run.session, state.settings)) { add(); return; }
    const n = run.session.boulder.projects.length;
    modal(`Già ${n} progetti oggi`, `Nella sessione al limite conviene concentrarsi su 2 progetti, al massimo ${state.settings.projectMax}: con troppi blocchi i tentativi buoni si disperdono. Aggiungerne un altro?`, [
      { label: 'Resto su questi', cls: 'primary' },
      { label: 'Aggiungi comunque', cls: 'ghost', fn: add },
    ]);
  },
  projLevel: el => { curProject().level = L.clampLevel(el.dataset.v); persistRun(); render(); },
  projOutcome: el => {
    const p = curProject();
    p.outcome = p.outcome === el.dataset.v ? null : el.dataset.v;
    persistRun(); render();
  },
  projStyle: el => {
    const p = curProject();
    p.style = p.style === el.dataset.v ? '' : el.dataset.v;
    persistRun(); render();
  },
  attempt: () => { L.addAttempt(curProject()); startRest(); persistRun(); render(); },
  attemptMinus: () => { L.addAttempt(curProject(), -1); persistRun(); render(); },
  // --- boulder B ---
  volLevel: el => { run.volLevel = L.clampLevel(el.dataset.v); persistRun(); render(); },
  volAdd: el => {
    L.volumeAdd(run.session.boulder, run.volLevel ?? state.settings.volumeLevel, el.dataset.sent === '1', now());
    startRest();
    persistRun(); render();
  },
  volUndo: () => { L.volumeUndo(run.session.boulder); persistRun(); render(); },
  next: () => next(),
  pause: () => togglePause(),
  skip: () => skip(),
  repeat: () => repeat(),
  exit: () => exitPressed(),
  pain: () => painPressed(),
  finish: () => finishSession(),
  failHang: () => failHang(),
  confirmWarm: () => { run.session.warmup.done = true; next(); },
  backWarm: () => goToIndex(0),
  painContinue: () => {
    run.painStopped = false;
    enterStep(idxOf(x => x.kind === 'bw'));
    render();
  },
  check: el => {
    const i = Number(el.dataset.i);
    run.session.warmup.checks[i] = !run.session.warmup.checks[i];
    persistRun(); render();
  },
  hangEdge: el => {
    const h = run.session.hang;
    h.edgeMm = clamp(h.edgeMm + Number(el.dataset.d), 4, 60);
    persistRun(); render();
  },
  hangGrip: el => { run.session.hang.grip = el.dataset.v; persistRun(); render(); },
  hangLoad: el => {
    const h = run.session.hang;
    h.addedKg = L.round1(clamp(h.addedKg + Number(el.dataset.d), -60, 100));
    persistRun(); render();
  },
  rpe: el => {
    const st = step();
    const target = st.set != null ? run.session.hang.sets[st.set] : run.session.hang.reps[st.rep];
    target.rpe = Number(el.dataset.v);
    persistRun(); render();
  },
  setHeld: el => {
    const h = run.session.hang;
    const x = h.sets[step().set];
    x.heldReps = clamp(L.setHeldReps(h, x) + Number(el.dataset.d), 0, h.repsPerSet);
    x.done = true;
    persistRun(); render();
  },
  held: el => {
    const r = run.session.hang.reps[step().rep];
    r.heldS = clamp((r.heldS ?? r.targetS) + Number(el.dataset.d), 0, r.targetS + 30);
    persistRun(); render();
  },
  bwVal: el => {
    const st = step();
    const e = run.session.bodyweight.rounds[st.round][st.exIndex];
    e.value = clamp(Number(e.value) + Number(el.dataset.d), 0, 999);
    persistRun(); render();
  },
  bwLoad: el => {
    const st = step();
    const e = run.session.bodyweight.rounds[st.round][st.exIndex];
    e.loadKg = clamp((e.loadKg || 0) + Number(el.dataset.d), -50, 100);
    persistRun(); render();
  },
  bwDone: () => {
    const st = step();
    run.session.bodyweight.rounds[st.round][st.exIndex].done = true;
    next();
  },
  hollowStart: () => {
    run.hollow = { startedAt: now() };
    render();
  },
  hollowStop: () => {
    const st = step();
    const e = run.session.bodyweight.rounds[st.round][st.exIndex];
    e.value = Math.floor((now() - run.hollow.startedAt) / 1000);
    run.hollow = null;
    persistRun(); render();
  },
  // --- home ---
  startDeload: () => { state = L.startDeload(state, now()); persist(); toast('🌿 Settimana di scarico iniziata'); },
  snoozeDeload: () => { state = L.snoozeDeload(state, now()); persist(); render(); },
  endDeload: () => modal('Terminare lo scarico?', 'Dalla prossima sessione torna l\'hangboard.', [
    { label: 'Sì, termina', cls: 'primary', fn: () => { state = L.endDeloadNow(state, now()); persist(); render(); } },
    { label: 'Annulla', cls: 'ghost' },
  ]),
  applyProg: el => {
    const rep = el.dataset.target === 'rep';
    const sug = rep ? L.repeaterSuggestion(state, now()) : L.progressionSuggestion(state, now());
    const opt = sug?.options.find(o => o.type === el.dataset.type);
    if (!opt) return;
    state = L.applyProgression(state, opt, now());
    persist();
    toast('📈 Progressione applicata');
  },
  snoozeProg: el => { state = L.snoozeProgression(state, now(), el.dataset.target); persist(); render(); },
  // --- navigazione / storico ---
  nav: el => { ui.screen = el.dataset.to; render(); window.scrollTo(0, 0); },
  detail: el => { ui.detailId = el.dataset.id; ui.screen = 'detail'; render(); },
  histFilter: el => { ui.histFilter = el.dataset.v; render(); },
  deleteSession: el => modal('Eliminare la sessione?', 'L\'operazione non si può annullare.', [
    { label: 'Elimina', cls: 'danger', fn: () => {
      state.sessions = state.sessions.filter(s => s.id !== el.dataset.id);
      persist(); ui.screen = 'history'; toast('Sessione eliminata');
    } },
    { label: 'Annulla', cls: 'ghost' },
  ]),
  // --- impostazioni ---
  notifPerm: async () => { await F.askNotificationPermission(); render(); },
  exportJSON: () => shareOrDownload(`scheda-arrampicata-${stamp()}.json`, L.toJSON(state), 'application/json'),
  exportCSV: () => shareOrDownload(`scheda-arrampicata-${stamp()}.csv`, L.toCSV(state), 'text/csv'),
  resetAll: () => modal('Cancellare tutti i dati?', 'Sessioni, eventi e impostazioni verranno eliminati. Fai prima un backup!', [
    { label: 'Cancella tutto', cls: 'danger', fn: () => { state = L.initialState(now()); persist(); toast('Dati cancellati'); } },
    { label: 'Annulla', cls: 'ghost' },
  ]),
  modal: el => {
    const b = ui.modal?.buttons[Number(el.dataset.i)];
    ui.modal = null;
    if (b?.fn) b.fn(); else render();
  },
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.act];
  if (fn) fn(el);
});

document.addEventListener('input', e => {
  const el = e.target;
  if (el.matches('[data-input="notes"]') && run) {
    run.session.boulder.notes = el.value;
    persistRun();
  } else if (el.matches('[data-input="projNotes"]') && run) {
    curProject().notes = el.value;
    persistRun();
  }
});

document.addEventListener('change', async e => {
  const el = e.target;
  if (el.matches('[data-setting]')) {
    const key = el.dataset.setting;
    if (el.type === 'number') {
      const v = parseFloat(el.value.replace(',', '.'));
      if (Number.isNaN(v)) { render(); return; }
      // I livelli seguono la scala della palestra (1–7)
      // Conteggi (serie, ripetizioni, progetti, secondi dei repeaters): interi e almeno 1
      const counts = ['repSets', 'repMinSets', 'repMaxSets', 'repReps', 'repOnSec', 'repOffSec', 'projectMax', 'hangRepsA', 'volumeTarget'];
      state.settings[key] = ['volumeLevel', 'projectLevel'].includes(key) ? L.clampLevel(v)
        : counts.includes(key) ? Math.max(1, Math.round(v)) : v;
      if (state.settings[key] !== v) el.value = state.settings[key];
    } else {
      state.settings[key] = el.value.trim() || L.defaultSettings()[key];
    }
    persist();
  } else if (el.matches('[data-toggle]')) {
    state.settings[el.dataset.toggle] = el.checked;
    F.setFeedbackOptions({ vibration: state.settings.vibration });
    persist();
  } else if (el.matches('[data-import]') && el.files?.[0]) {
    try {
      const imported = L.fromJSON(await el.files[0].text(), now());
      modal('Importare il backup?', `Contiene ${imported.sessions.length} sessioni. I dati attuali verranno sostituiti.`, [
        { label: 'Importa', cls: 'primary', fn: () => { state = imported; persist(); toast('✅ Backup importato'); } },
        { label: 'Annulla', cls: 'ghost' },
      ]);
    } catch (err) {
      toast(`⚠️ ${err.message}`);
    }
    el.value = '';
  }
});

// Service worker: rende l'app installabile e utilizzabile offline.
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(err => console.warn('SW non registrato', err));
}

render();
tick();
