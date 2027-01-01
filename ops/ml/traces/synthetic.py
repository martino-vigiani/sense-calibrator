"""Tracce SINTETICHE a 250 Hz con spostamento e tocco noti.

Servono solo a provare che il banco funziona. Le forme (tremito del pollice,
vibrazioni, ampiezze) sono inventate, non misurate: nessun punteggio ottenuto
qui dice come andrà un modello su un DualSense vero.
"""
import numpy as np
from trace_format import BEGIN, END, HID_REPLY, HID_SEND, I16, from_reports

HZ = 250


def smooth(r, n, hz):
    """Rumore lento con frequenza di taglio circa hz, varianza 1."""
    k = max(2, int(HZ / hz / 2)); x = np.convolve(r.normal(size=n + 2 * k), np.hanning(2 * k + 1), 'valid')[:n]
    return x / (x.std() + 1e-9)


def one(seed, group):
    r = np.random.default_rng(seed); gr = np.random.default_rng([99, group])   # il "controller": rumore e vizi propri
    a, s, z = (int(HZ * r.uniform(*w)) for w in ((2.5, 4), (3, 6), (1, 2))); n = a + s + z
    t = np.cumsum(np.where(r.random(n) < .002, r.uniform(.01, .04, n), 1 / HZ + r.normal(0, 2e-4, n).clip(-1e-3, 1e-3))); t -= t[0]
    noise = gr.uniform(.15, .7); prone = gr.random() < .35
    shift = np.where(r.random(4) < (.5 if prone else .03), r.choice([-1, 1], 4) * r.uniform(1.5, 8, 4), 0.)
    contact = r.random() < .4; tt = np.arange(n) / HZ; inn = (np.arange(n) >= a) & (np.arange(n) < a + s)
    x = 127.5 + r.normal(0, 3, 4)[None] + r.normal(0, noise, (n, 4)) + np.stack([smooth(r, n, .3) for _ in range(4)], 1) * .25
    x += inn[:, None] * shift
    x[a + s:] += -(x[a:a + s].mean(0) - 127.5) + (shift if s else 0)           # dopo il commit: centro = media della sessione
    for side in (0, 2):                                                        # rilasci prima dell'avvio
        for _ in range(r.integers(0, 3)):
            c = r.uniform(.2, a / HZ - 1); d = r.uniform(.2, .6); w = (tt > c) & (tt < c + d); th = r.uniform(0, 2 * np.pi)
            x[w, side:side + 2] += np.sin(np.pi * (tt[w] - c) / d)[:, None] * 90 * np.array([np.cos(th), np.sin(th)])
    hold = r.uniform(.2, 1.5)                                                  # controller in mano: l'IMU trema senza tocco
    imu = np.stack([smooth(r, n, 10) for _ in range(6)], 1) * hold * 12 + r.normal(0, 4, (n, 6)); imu[:, 4] += 8192
    if r.random() < .25:                                                       # colpo sul tavolo: negativo difficile
        c = r.integers(a, a + s); k = np.exp(-np.abs(np.arange(n) - c) / 12); imu += k[:, None] * r.normal(0, 400, 6); x += k[:, None] * r.normal(0, 1.5, 4)
    if contact:
        side = r.choice([0, 2]); amp = r.uniform(.5, 3); c = a + int(r.uniform(0, .6) * s); on = (np.arange(n) >= c) & (np.arange(n) < c + int(r.uniform(.4, 1) * s)) & inn
        ramp = np.convolve(on, np.ones(25) / 25, 'same')
        trem = smooth(r, n, 9); x[:, side:side + 2] += ramp[:, None] * (amp * r.choice([-1, 1], 2) + amp * .5 * np.stack([trem, smooth(r, n, 5)], 1)); imu[:, :3] += (ramp * trem)[:, None] * r.normal(0, 15, 3)
    R = np.zeros((n, 63), np.uint8); R[:, :4] = np.clip(np.round(x), 0, 255)   # stessa disposizione della specifica
    for k, o in enumerate(I16.values()):
        v = np.clip(np.round(imu[:, k]), -32768, 32767).astype(np.int16).view(np.uint16); R[:, o], R[:, o + 1] = v & 255, v >> 8
    marks = [(0, 0x01, 1), (a, HID_SEND, BEGIN), (a, HID_REPLY, BEGIN), (a + s, HID_SEND, END), (a + s, HID_REPLY, END), (n, 0x02, 0)]
    return from_reports(t, R, marks, f'syn{group}', dict(contact=int(contact), shift=shift))


def many(n, seed=0, per_group=4):
    return [one([seed, i], seed * 100_000 + i // per_group) for i in range(n)]
