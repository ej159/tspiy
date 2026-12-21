// confetti.js — the Finish! celebration (v0.4.15 item 3). Vanilla canvas, no
// libraries: ONE click-through canvas burst that explodes from above the
// middle of the screen, rains down with gravity + spin, and cleans itself up.
//
// Guarantees:
//  - NEVER blocks interaction: pointer-events:none, no overlay element.
//  - ENDS cleanly: the burst runs a fixed ~2.8 s, then the canvas is removed
//    (a second Finish press removes any burst already running first).
//  - SMALL PHONES: the canvas is the viewport size (devicePixelRatio-capped
//    at 2 for crispness) and the particle count scales with screen area.
//  - ACCESSIBILITY: prefers-reduced-motion → NO burst at all (the stats
//    screen still appears; the celebration is decoration, never information).

const COLORS = ['#58c98a', '#4f9ddc', '#f2a33c', '#e94f64', '#f7e8c9', '#c77dff'];
const DURATION_MS = 2800;

export function launchConfetti() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  // One burst at a time: drop any canvas a previous press left behind.
  document.querySelectorAll('canvas.confetti-burst').forEach((c) => c.remove());

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = window.innerWidth;
  const h = window.innerHeight;
  const canvas = document.createElement('canvas');
  canvas.className = 'confetti-burst';
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  if (!ctx) { canvas.remove(); return; }
  ctx.scale(dpr, dpr);

  // Particle count scales with the viewport (a phone gets fewer, not fewer
  // visible — the burst still reads; a tablet/desktop gets more).
  const count = Math.max(60, Math.min(160, Math.round((w * h) / 6000)));
  const parts = [];
  const cx = w / 2;
  const cy = h * 0.38; // the explosion point — above middle, in the thumb zone
  for (let i = 0; i < count; i++) {
    const angle = Math.random() * Math.PI * 2;
    const speed = 180 + Math.random() * 560; // px/s — a loud but tasteful burst
    parts.push({
      x: cx, y: cy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 120, // a slight upward bias — fireworks, not sprinklers
      size: 4 + Math.random() * 6,
      color: COLORS[(Math.random() * COLORS.length) | 0],
      rot: Math.random() * Math.PI * 2,
      vrot: (Math.random() - 0.5) * 12, // rad/s
      shape: Math.random() < 0.3 ? 'circle' : 'rect',
    });
  }

  const GRAVITY = 1150; // px/s²
  const start = performance.now();
  let last = start;

  function frame(now) {
    if (!canvas.isConnected) return; // replaced by a newer burst — stand down
    const t = now - start;
    const dt = Math.min(0.05, (now - last) / 1000); // clamp: a backgrounded tab must not teleport particles
    last = now;
    ctx.clearRect(0, 0, w, h);
    const fade = t > DURATION_MS * 0.7 ? 1 - (t - DURATION_MS * 0.7) / (DURATION_MS * 0.3) : 1;
    for (const p of parts) {
      p.vy += GRAVITY * dt;
      p.vx *= 1 - 0.6 * dt; // air drag — the burst spreads, then settles
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.rot += p.vrot * dt;
      ctx.globalAlpha = Math.max(0, fade);
      ctx.fillStyle = p.color;
      if (p.shape === 'circle') {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
        ctx.restore();
      }
    }
    ctx.globalAlpha = 1;
    if (t < DURATION_MS) requestAnimationFrame(frame);
    else canvas.remove(); // END CLEANLY — no leftover canvas, no live RAF
  }
  requestAnimationFrame(frame);
}