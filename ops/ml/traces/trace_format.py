"""L'unico punto che conosce la forma delle tracce grezze.

Tutto il resto lavora su Trace. Il binario (docs/raw-traces.md) NON si decodifica
qui: lo fa il decoder del server, che esporta report e marcatori. Questo file
li traduce soltanto: from_reports() prende la matrice dei report da 63 byte e
la lista dei marcatori. Se l'esportazione cambia forma, cambia solo lei.

Gli scostamenti oltre i byte 0-3 vengono da documentazione pubblica e non sono
confermati sull'hardware (colonna P della specifica).
"""
import io, json, pathlib
from dataclasses import dataclass, field
import numpy as np

STICKS = ('lx', 'ly', 'rx', 'ry')                 # byte grezzi del report, 0-255
MOTION = ('gx', 'gy', 'gz', 'ax', 'ay', 'az')     # conteggi grezzi del sensore
I16 = {'gx': 15, 'gy': 17, 'gz': 19, 'ax': 21, 'ay': 23, 'az': 25}  # P: da confermare
HID_SEND, HID_REPLY, BEGIN, END = 0x10, 0x12, 1, 3  # marcatori e comandi del centraggio
PHASES = ('before', 'session', 'after')           # prima di calibBegin, sessione aperta, dopo calibEnd


@dataclass
class Trace:
    t: np.ndarray                 # secondi dal primo report, non decrescenti
    ch: dict                      # nome -> array lungo come t; i canali in più si ignorano
    phases: list                  # [(nome, primo indice, indice dopo l'ultimo)]
    group: str                    # unità della divisione train/test: visita o controller
    labels: dict = field(default_factory=dict)  # contact: 0/1, shift: 4 valori in LSB; assenti se ignoti

    def check(self):
        n = len(self.t)
        if n < 2 or np.any(np.diff(self.t) < 0): raise ValueError('tempi assenti o decrescenti')
        for c in STICKS:
            if c not in self.ch: raise ValueError(f'manca il canale {c}')
        if any(len(v) != n for v in self.ch.values()): raise ValueError('canali di lunghezza diversa')
        for name, a, b in self.phases:
            if name not in PHASES or not 0 <= a <= b <= n: raise ValueError(f'fase non valida: {name} {a} {b}')
        if not any(p[0] == 'session' for p in self.phases): raise ValueError('manca la fase session')
        return self


def from_reports(t, reports, markers, group, labels=None, nth=0):
    """t in secondi; reports (n, 63) uint8; markers [(i, code, a)], con i = report già
    registrati prima del marcatore. La sessione va dalla risposta a calibBegin
    all'invio di calibEnd (o all'ultimo report, se non si è chiusa); nth sceglie
    la passata. I marcatori sconosciuti si ignorano."""
    R = np.asarray(reports, np.uint8); n = len(R)
    begins = [i for i, c, a in markers if (c, a) == (HID_SEND, BEGIN)]
    if nth >= len(begins): raise ValueError('la traccia non contiene questa passata')
    send = begins[nth]; stop = begins[nth + 1] if nth + 1 < len(begins) else n
    at = lambda code, cmd, lo: next((i for i, c, a in markers if (c, a) == (code, cmd) and lo <= i <= stop), None)
    opened = at(HID_REPLY, BEGIN, send)
    if opened is None: raise ValueError('calibBegin senza risposta: la sessione non è databile')
    close = at(HID_SEND, END, opened); done = None if close is None else at(HID_REPLY, END, close)
    prev = max([i for i, c, a in markers if (c, a) == (HID_REPLY, END) and i <= send], default=0)
    phases = [('before', prev, send), ('session', opened, stop if close is None else close)] + ([('after', done, stop)] if done is not None else [])
    ch = {c: R[:, i] for i, c in enumerate(STICKS)}
    if R.shape[1] >= 27: ch.update({c: (R[:, o].astype(np.uint16) | R[:, o + 1].astype(np.uint16) << 8).view(np.int16) for c, o in I16.items()})
    return Trace(np.asarray(t, float), ch, phases, group, labels or {}).check()


DECODERS = {}


def decoder(magic):
    def add(f): DECODERS[magic] = f; return f
    return add


def decode(data):
    for magic, f in DECODERS.items():
        if data.startswith(magic): return f(data).check()
    raise ValueError(f'formato di traccia sconosciuto: {data[:4]!r}')


@decoder(b'PK\x03\x04')
def _npz(data):
    z = np.load(io.BytesIO(data), allow_pickle=False); m = json.loads(str(z['meta']))
    return Trace(z['t'], {k[3:]: z[k] for k in z.files if k.startswith('ch_')}, [tuple(p) for p in m['phases']], m['group'], m['labels'])


def encode_npz(tr):
    b = io.BytesIO(); lab = {k: (v.tolist() if hasattr(v, 'tolist') else v) for k, v in tr.labels.items()}
    np.savez_compressed(b, t=tr.t, meta=json.dumps(dict(phases=tr.phases, group=tr.group, labels=lab)), **{f'ch_{k}': v for k, v in tr.ch.items()})
    return b.getvalue()


def load_dir(path):
    return [decode(p.read_bytes()) for p in sorted(pathlib.Path(path).iterdir()) if p.is_file() and not p.name.startswith('.')]


def load_export(path, skipped=None):
    """Le tracce esportate da `traces-report-cli.mjs --export`, una Trace per passata di Quick.

    Niente etichette: quelle (tocco, spostamento) si raccolgono al banco. Il gruppo
    è la visita. Una traccia con parti mancanti, con report da meno di 27 byte o
    senza una sessione databile si salta e si conta in `skipped`, mai in silenzio.
    """
    path = pathlib.Path(path); out = []; skipped = {} if skipped is None else skipped
    def skip(why): skipped[why] = skipped.get(why, 0) + 1
    for line in (path / 'index.jsonl').read_text().splitlines():
        h = json.loads(line)
        if h['kind'] != 'quick': skip('not quick'); continue
        if h['missingParts']: skip('missing parts'); continue
        a = np.load(path / h['file'], allow_pickle=False)
        if len(a) < 2 or a['report'].shape[1] < 27: skip('too short'); continue
        # I tempi possono ripetersi o tornare indietro di poco: l'ordine è quello di arrivo.
        t = np.maximum.accumulate(a['t_us'].astype(np.int64)); t = (t - t[0]) / 1e6
        marks = [(m['i'], m['code'], m['a']) for m in h['markers']]
        passes = sum((c, k) == (HID_SEND, BEGIN) for _, c, k in marks)
        if not passes: skip('no session'); continue
        for nth in range(passes):
            try: out.append(from_reports(t, a['report'], marks, h['sid'], nth=nth))
            except ValueError: skip('session not dated')
    return out
