// La scrittura in memoria: modale di conferma e ciclo di flash.

import { NV_UNKNOWN_MESSAGE } from '../ds5.js';
import { buildFlashEvent, flashResultFor } from '../telemetry-v2.js';
import { flashSummary } from '../ui/outcome.js';
import { calTimeline, closeSaveChapter, countInSaveChapter, saveChapter } from './calib-events.js';
import { diagNote } from './diag-log.js';
import { $, esc, log, toast } from './dom.js';
import { closeModal, openModal } from './modals.js';
import { NV_UNLOCKED_MESSAGE, refreshNv } from './nv.js';
import { blockedForPowerCycle } from './power-cycle.js';
import { markTabUnsaved, setUnsaved, updateWriteLock } from './save-step.js';
import { currentDevice, ds5, ops } from './session.js';
import { syncBusyTitle } from './tab-title.js';
import { emitV2, recordEvent } from './telemetry.js';
import { blockedByRangeWriteLock, centerSaved, currentWriteLock, lastCenterView } from './write-lock.js';

// Il DS5 ha smesso di rispondere (timeout): nessun altro comando su questa
// connessione. Se il comando appeso era un commit la RAM (o la NVS) può essere
// cambiata, quindi lo stato "non salvato" si alza per prudenza.
export let flashing = false;
export function forgetFlash() { flashing = false; }

// Modale di Write: le cifre dell'ultimo esito e, se l'esito è peggiore
// dell'inizio o perso, avviso, Cancel col fuoco e una seconda conferma.
export function openFlashModal(source = 'block') {
  $('btn-flash-go').disabled = false; // disattivato da doFlash al click precedente
  const lock = updateWriteLock();
  if (lock.mode === 'disabled') { toast(lock.reasons[0].text, 7000); return; }
  countInSaveChapter(source === 'reminder' ? 'reminderOpens' : 'opens');
  const summary = flashSummary(lastCenterView, lock);
  const numbers = $('flash-numbers');
  numbers.innerHTML = summary.numbers.map(line => `<li>${esc(line)}</li>`).join('');
  numbers.classList.toggle('hidden', summary.numbers.length === 0);
  const ack = $('flash-ack');
  ack.checked = false;
  $('flash-warning').classList.toggle('hidden', !summary.guarded);
  $('flash-warning-text').textContent = summary.guarded ? `${summary.warnings.join(' ')} Saving makes it permanent.` : '';
  $('btn-flash-go').disabled = summary.guarded;
  $('btn-flash-go').textContent = summary.guarded ? 'Write anyway' : 'Write permanently';
  // Il fuoco va su Cancel quando il risultato è a rischio (meccanismo di WS6).
  $('btn-flash-cancel').toggleAttribute('data-autofocus', summary.guarded);
  openModal('modal-flash');
}

// Seconda conferma per un risultato a rischio: Write si attiva solo spuntata.
export function syncFlashAck() {
  if (!$('flash-warning').classList.contains('hidden')) $('btn-flash-go').disabled = !$('flash-ack').checked;
}

export function cancelFlash() {
  countInSaveChapter('cancels');
  closeModal('modal-flash');
}

export async function doFlash() {
  // Guardia e disattivazione sincrone, prima di qualunque await: un doppio
  // click arriva mentre il primo flash è ancora in volo e, senza questo,
  // lancerebbe un secondo ciclo unlock → lock sulla NVS. Il bottone torna
  // attivo solo alla prossima apertura del modale, non nel finally: durante
  // l'animazione di chiusura sarebbe di nuovo cliccabile.
  if (!ds5 || ops.busy || blockedForPowerCycle() || blockedByRangeWriteLock()) return;
  // Blocco di Write (WS5), anche qui e non solo sul bottone: un risultato
  // catastrofico, un asse incollato o un range incompleto non si scrivono mai;
  // uno peggiore dell'inizio solo con la seconda conferma spuntata.
  const lock = currentWriteLock();
  if (lock.mode === 'disabled' || (lock.mode === 'guarded' && !$('flash-ack').checked)) return;
  const controller = ds5;
  const flashDevice = currentDevice();
  const chapter = saveChapter;
  $('btn-flash-go').disabled = true;
  const op = ops.beginOp();
  diagNote('start', { op: 'flash' });
  closeModal('modal-flash');
  flashing = true;
  countInSaveChapter('attempts');
  const attempt = saveChapter?.attempts ?? 1;
  const noteFlash = (error, nv) => {
    const result = flashResultFor(error, nv);
    if (ds5 === controller && ops.isCurrent(op) && saveChapter === chapter && chapter) chapter.lastFlash = result;
    calTimeline.op('flash');
    emitV2(ctx => buildFlashEvent(ctx, { result, nv, attempt, lock: lock.mode }), { device: flashDevice });
  };
  try {
    await controller.flash();
    const nv = await refreshNv(controller);
    const current = ds5 === controller && ops.isCurrent(op);
    // Parola di stato grezza della NVS dopo il flash (verifica hardware H1).
    // Il DualSense reale ha risposto 0x03030201 (locked) dopo un flash.
    // Solo locked/pending_reboot confermano il salvataggio; un timeout della
    // verifica non può trasformarsi in successo per esclusione di unlocked.
    const raw = typeof nv?.raw === 'number' ? `0x${nv.raw.toString(16).padStart(8, '0')}` : 'n/a';
    console.info('[flash] NVS status after flash:', nv?.status ?? null, raw);
    log(`NVS status after flash: ${nv?.status ?? 'n/a'} (raw ${raw}).`);
    if (nv?.status !== 'locked' && nv?.status !== 'pending_reboot') {
      recordEvent('flash', { ok: false, nv: nv?.status ?? null, ...flashDevice });
      noteFlash(null, nv);
      if (!current) return;
      toast(nv?.status === 'unlocked' ? `Save not confirmed: ${NV_UNLOCKED_MESSAGE}`
        : 'Save not confirmed: memory status could not be verified. Keep this calibration unsaved and check the controller before trying again.', 8000, { alert: true });
      log(`Flash not confirmed: NVS ${nv?.status ?? 'unknown'}.`);
      return;
    }
    recordEvent('flash', { ok: true, nv: nv?.status ?? null, ...flashDevice });
    noteFlash(null, nv);
    if (!current) return;
    closeSaveChapter('saved');
    setUnsaved(false);
    markTabUnsaved(false);
    centerSaved();
    if (nv?.status === 'pending_reboot') {
      toast('Saved. The controller needs a restart: use the "Restart" button.', 5000);
    } else {
      toast('Calibration saved to the controller’s memory.');
    }
    log('Flash complete.');
  } catch (error) {
    // Anche qui si rilegge lo stato: un unlock riuscito seguito da un lock
    // fallito lascia la NVS aperta, e il chip deve dirlo (e bloccare Quick).
    const nv = await refreshNv(controller);
    recordEvent('flash', { ok: false, nv: nv?.status ?? null, err: String(error.message || error).slice(0, 120), ...flashDevice });
    noteFlash(error, nv);
    if (ds5 !== controller || !ops.isCurrent(op)) return;
    if (error.nvUnknown) toast(NV_UNKNOWN_MESSAGE, 8000, { alert: true });
    else toast(`Error while saving: ${error.message}`, 5000, { alert: true });
    log(`Flash error: ${error.message}`);
  } finally {
    if (ds5 === controller && ops.isCurrent(op)) flashing = false;
    ops.endOp(op);
    if (ds5 === controller) syncBusyTitle();
  }
}
