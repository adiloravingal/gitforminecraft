// All artwork is generated here — no third-party images.
//   Cosmos.Starfield  full-window pixel-art space background (stars, dithered nebula, planet)
//   Cosmos.Island     floating voxel island with a beacon whose beam shows server status
(function () {
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);

  // ---------------------------------------------------------------- textures
  function texture(seed, fn) {
    const c = document.createElement('canvas');
    c.width = c.height = 16;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(16, 16);
    const r = rng(seed);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const col = fn(x, y, r);
        if (!col) continue;
        const [R, G, B] = hex(col);
        const i = (y * 16 + x) * 4;
        img.data[i] = R; img.data[i + 1] = G; img.data[i + 2] = B; img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }
  const pick = (r, list) => list[Math.floor(r() * list.length)];
  const GRASS = ['#4f9a36', '#5aa83d', '#468a30', '#63b444', '#3f7f2c', '#57a23a'];
  const DIRT = ['#79513a', '#86593f', '#6c4733', '#93644a', '#5f3e2c'];
  const STONE = ['#6f7283', '#7c7f90', '#646777', '#878a9b', '#5a5d6c'];
  const BARK = ['#5a3d29', '#6b4931', '#4b3222', '#74523a'];
  const LEAF = ['#2f7a3a', '#3a8c43', '#276a33', '#45a04c', '#1f5a2c'];

  const TEX = {
    grassTop: texture(11, (x, y, r) => pick(r, GRASS)),
    grassSide: (() => {
      const drip = [...Array(16)].map((_, i) => 3 + ((i * 7 + 3) % 4 === 0 ? 2 : (i * 5) % 3 === 0 ? 1 : 0));
      return texture(12, (x, y, r) => (y < drip[x] ? pick(r, GRASS) : pick(r, DIRT)));
    })(),
    dirt: texture(13, (x, y, r) => pick(r, DIRT)),
    stone: texture(14, (x, y, r) => {
      const crack = (x + y * 3) % 11 === 0 || (x * 2 + y) % 13 === 0;
      return crack ? '#55586a' : pick(r, STONE);
    }),
    // crystal-studded underside rock: the "cosmic" part of the island
    crystal: texture(15, (x, y, r) => {
      const gem = ((x - 7) ** 2 + (y - 8) ** 2 < 6) || ((x - 3) ** 2 + (y - 3) ** 2 < 2) || ((x - 12) ** 2 + (y - 12) ** 2 < 2);
      if (gem) return pick(r, ['#9f7cf6', '#b69afc', '#8a63ee', '#d3c2ff']);
      return pick(r, STONE);
    }),
    logSide: texture(16, (x, y, r) => (x % 4 === 0 ? BARK[2] : pick(r, BARK))),
    logTop: texture(17, (x, y) => {
      const d = Math.max(Math.abs(x - 7.5), Math.abs(y - 7.5));
      return d > 6.5 ? BARK[2] : ['#b88a5a', '#a77a4c', '#c99a68'][Math.floor(d) % 3];
    }),
    leaves: texture(18, (x, y, r) => (r() < 0.12 ? '#174a24' : pick(r, LEAF))),
    beacon: texture(19, (x, y) => {
      const edge = x === 0 || y === 0 || x === 15 || y === 15;
      const core = x >= 5 && x <= 10 && y >= 5 && y <= 10;
      if (edge) return '#d9fbff';
      if (core) return (x + y) % 3 === 0 ? '#ffffff' : '#a5f3fc';
      return (x * 3 + y) % 7 === 0 ? '#5eead4' : '#1e6f78';
    }),
  };

  // ---------------------------------------------------------------- island
  class Island {
    constructor(canvas, { seed = 7, small = false } = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.small = small;
      this.state = { mode: 'off', color: '#5eead4', power: 0 };
      this.shown = 0; // animated beam strength
      this.particles = [];
      this.build(seed);
      this.resize();
      new ResizeObserver(() => this.resize()).observe(canvas);
      this.t0 = performance.now();
      const loop = (now) => {
        this.raf = requestAnimationFrame(loop);
        if (document.hidden) return;
        if (now - (this.last || 0) < 1000 / 30) return; // 30 fps is plenty
        this.last = now;
        this.draw((now - this.t0) / 1000);
      };
      if (reduceMotion) this.draw(0); else this.raf = requestAnimationFrame(loop);
    }

    setState(s) {
      Object.assign(this.state, s);
      if (reduceMotion) this.draw(0);
    }

    build(seed) {
      const r = rng(seed);
      const blocks = new Map();
      const put = (x, y, z, t) => blocks.set(`${x},${y},${z}`, { x, y, z, t });
      const R = 4.1;
      // body: grass on top, then dirt, then a long rocky taper with crystals
      const layers = [[0, 0, 'grass'], [-1, 0.35, 'dirt'], [-2, 0.8, 'dirt'], [-3, 1.25, 'stone'], [-4, 1.7, 'stone'], [-5, 2.2, 'stone'], [-6, 2.7, 'stone'], [-7, 3.2, 'stone'], [-8, 3.65, 'stone']];
      for (let x = -5; x <= 5; x++) {
        for (let y = -5; y <= 5; y++) {
          const d = Math.hypot(x, y) + (r() - 0.5) * 0.7;
          for (const [z, shrink, type] of layers) {
            if (d >= R - shrink) continue;
            let t = type;
            if (t === 'dirt' && z === -2 && r() < 0.3) t = 'stone';
            if (t === 'stone' && z <= -3 && r() < 0.22) t = 'crystal';
            put(x, y, z, t);
          }
        }
      }
      // hanging rock spikes
      for (const [x, y, len] of [[-1, 2, 1], [2, 0, 1]]) {
        let z = -1;
        while (blocks.has(`${x},${y},${z - 1}`)) z--;
        for (let i = 1; i <= len; i++) put(x, y, z - i, i === len && r() < 0.6 ? 'crystal' : 'stone');
      }
      // gentle hill at the back
      for (const [x, y] of [[-1, -2], [0, -2], [-1, -3], [0, -3], [1, -3]]) if (blocks.has(`${x},${y},0`)) put(x, y, 1, 'grass');
      // tree on the left side, compact canopy
      const tx = -2, ty = 1;
      for (let z = 1; z <= 3; z++) put(tx, ty, z, 'log');
      for (let x = tx - 1; x <= tx + 1; x++) {
        for (let y = ty - 1; y <= ty + 1; y++) {
          for (let z = 3; z <= 4; z++) {
            if (x === tx && y === ty && z === 3) continue;
            if (z === 3 && Math.abs(x - tx) + Math.abs(y - ty) === 2 && r() < 0.5) continue;
            put(x, y, z, 'leaves');
          }
        }
      }
      put(tx, ty, 5, 'leaves');
      put(tx - 1, ty, 5, 'leaves');
      put(tx, ty - 1, 5, 'leaves');
      // beacon on a stone pedestal, front-right
      this.beacon = { x: 1, y: 1, z: 1 };
      put(1, 1, 0, 'stone');
      put(1, 1, 1, 'beacon');
      // flowers: decoration sprites on some grass tops
      this.flowers = [[3, 1, '#fde047'], [0, 3, '#f472b6'], [2, 2, '#a78bfa'], [-1, 3, '#fde047'], [3, -1, '#f472b6'], [-3, 2, '#a78bfa']]
        .filter(([x, y]) => blocks.has(`${x},${y},0`) && !blocks.has(`${x},${y},1`))
        .map(([x, y, c]) => ({ x, y, z: 0, c }));
      this.blocks = blocks;
      this.list = [...blocks.values()].sort((a, b) => (a.x + a.y) - (b.x + b.y) || a.z - b.z);
    }

    resize() {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = this.canvas.clientWidth || 300;
      const h = this.canvas.clientHeight || 300;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.w = w; this.h = h; this.dpr = dpr;
      // block size so the island (≈11 blocks wide, ≈13 tall) fits
      this.S = Math.max(8, Math.floor(Math.min(w / 13.5, h / 19)));
      if (reduceMotion) this.draw(0);
    }

    iso(x, y, z) {
      const S = this.S;
      return [this.ox + (x - y) * S, this.oy + (x + y) * S / 2 - z * S];
    }

    face(img, o, u, v, shade, tint) {
      const ctx = this.ctx;
      ctx.setTransform(u[0] / 16 * this.dpr, u[1] / 16 * this.dpr, v[0] / 16 * this.dpr, v[1] / 16 * this.dpr, o[0] * this.dpr, o[1] * this.dpr);
      ctx.drawImage(img, 0, 0);
      if (shade) { ctx.fillStyle = `rgba(10,8,30,${shade})`; ctx.fillRect(0, 0, 16, 16); }
      if (tint) { ctx.globalCompositeOperation = 'lighter'; ctx.fillStyle = tint; ctx.fillRect(0, 0, 16, 16); ctx.globalCompositeOperation = 'source-over'; }
    }

    draw(t) {
      const { ctx, S } = this;
      const st = this.state;
      const target = st.mode === 'off' ? 0 : st.mode === 'charging' ? 0.25 + 0.75 * (st.power || 0) : 1;
      this.shown += (target - this.shown) * 0.08;
      const beam = this.shown;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.imageSmoothingEnabled = false;

      const bob = reduceMotion ? 0 : Math.sin(t * 0.9) * S * 0.12;
      this.ox = this.w / 2;
      this.oy = this.h * 0.47 + bob;
      const [bc0, bc1] = hex(st.color || '#5eead4');
      const col = (a) => `rgba(${bc0},${bc1},${hex(st.color || '#5eead4')[2]},${a})`;

      // soft cosmic aura under the island
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      const ar = Math.min(S * 6, this.w / 2, this.h / 2);
      const aura = ctx.createRadialGradient(this.ox, this.oy + S * 3, 0, this.ox, this.oy + S * 3, ar);
      aura.addColorStop(0, `rgba(139,92,246,${0.22 + beam * 0.12})`);
      aura.addColorStop(1, 'rgba(139,92,246,0)');
      ctx.fillStyle = aura;
      ctx.fillRect(0, 0, this.w, this.h);

      const B = this.beacon;
      for (const b of this.list) {
        const { x, y, z, t: type } = b;
        const has = (dx, dy, dz) => this.blocks.has(`${x + dx},${y + dy},${z + dz}`);
        const top = this.iso(x, y, z + 1);
        const dist = Math.hypot(x - B.x, y - B.y, (z - B.z) * 1.5);
        const glow = beam > 0.02 && dist < 4.5 && type !== 'beacon' ? col((1 - dist / 4.5) * 0.28 * beam) : null;
        const tex = {
          grass: [TEX.grassTop, TEX.grassSide], dirt: [TEX.dirt, TEX.dirt], stone: [TEX.stone, TEX.stone], crystal: [TEX.stone, TEX.crystal],
          log: [TEX.logTop, TEX.logSide], leaves: [TEX.leaves, TEX.leaves], beacon: [TEX.beacon, TEX.beacon],
        }[type];
        if (!has(0, 0, 1)) this.face(tex[0], top, [S, S / 2], [-S, S / 2], 0, glow);
        if (!has(0, 1, 0)) this.face(tex[1], this.iso(x, y + 1, z + 1), [S, S / 2], [0, S], 0.25, glow);
        if (!has(1, 0, 0)) this.face(tex[1], this.iso(x + 1, y, z + 1), [-S, S / 2], [0, S], 0.45, glow);
      }

      // flowers (drawn in a second pass; they sit on top faces)
      const fp = Math.max(1, Math.round(S / 9));
      for (const f of this.flowers) {
        const [fx, fy] = this.iso(f.x + 0.5, f.y + 0.5, 1);
        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        ctx.fillStyle = '#2f7a3a';
        ctx.fillRect(Math.round(fx), Math.round(fy - fp * 3), fp, fp * 3);
        ctx.fillStyle = f.c;
        ctx.fillRect(Math.round(fx - fp), Math.round(fy - fp * 4), fp * 3, fp);
        ctx.fillRect(Math.round(fx), Math.round(fy - fp * 5), fp, fp * 3);
        ctx.fillStyle = '#fff7d6';
        ctx.fillRect(Math.round(fx), Math.round(fy - fp * 4), fp, fp);
      }

      // beacon beam + rising pixel sparks
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      const [bx, by] = this.iso(B.x + 0.5, B.y + 0.5, B.z + 1);
      if (beam > 0.02) {
        ctx.globalCompositeOperation = 'lighter';
        const flick = reduceMotion ? 1 : 0.92 + Math.sin(t * 7) * 0.04 + Math.sin(t * 13) * 0.03;
        const layers = [[S * 1.6, 0.10], [S * 0.8, 0.22], [S * 0.34, 0.55], [S * 0.12, 0.9]];
        for (const [wdt, a] of layers) {
          const g = ctx.createLinearGradient(0, by, 0, 0);
          g.addColorStop(0, col(a * beam * flick));
          g.addColorStop(0.7, col(a * beam * flick * 0.6));
          g.addColorStop(1, col(0));
          ctx.fillStyle = g;
          const px = Math.round(bx - wdt / 2);
          ctx.fillRect(px, 0, Math.round(wdt), by);
        }
        if (!reduceMotion && Math.random() < 0.5 * beam) {
          this.particles.push({ x: bx + (Math.random() - 0.5) * S * 0.6, y: by, v: S * (0.08 + Math.random() * 0.12), life: 1 });
        }
        const px = Math.max(2, Math.round(S / 7));
        for (const p of this.particles) {
          p.y -= p.v; p.life -= 0.012;
          ctx.fillStyle = col(p.life * beam);
          ctx.fillRect(Math.round(p.x / px) * px, Math.round(p.y / px) * px, px, px);
        }
        this.particles = this.particles.filter((p) => p.life > 0 && p.y > 0);
        ctx.globalCompositeOperation = 'source-over';
      } else {
        this.particles.length = 0;
      }
    }
  }

  // ---------------------------------------------------------------- starfield
  class Starfield {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.resize();
      addEventListener('resize', () => { clearTimeout(this.rt); this.rt = setTimeout(() => this.resize(), 120); });
      const loop = (now) => {
        requestAnimationFrame(loop);
        if (document.hidden || now - (this.last || 0) < 1000 / 12) return;
        this.last = now;
        this.draw(now / 1000);
      };
      if (reduceMotion) this.draw(0); else requestAnimationFrame(loop);
    }

    resize() {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = innerWidth;
      const h = innerHeight;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.dpr = dpr; this.w = w; this.h = h;
      this.unit = 2; // one "pixel" of art = 2 CSS px
      this.makeStatic();
    }

    // Nebula rendered at low resolution, ordered-dithered into a few colour
    // levels, then scaled up without smoothing → crisp pixel-art clouds.
    makeStatic() {
      const P = 4; // nebula pixel size in CSS px
      const lw = Math.ceil(this.w / P);
      const lh = Math.ceil(this.h / P);
      const low = document.createElement('canvas');
      low.width = lw; low.height = lh;
      const lc = low.getContext('2d');
      const img = lc.createImageData(lw, lh);
      const r = rng(42);
      const blobs = [
        { x: 0.18, y: 0.12, rx: 0.42, ry: 0.32, c: [124, 58, 237], a: 0.55 },
        { x: 0.82, y: 0.78, rx: 0.45, ry: 0.35, c: [20, 184, 166], a: 0.38 },
        { x: 0.62, y: 0.18, rx: 0.3, ry: 0.22, c: [219, 39, 119], a: 0.28 },
        { x: 0.3, y: 0.85, rx: 0.32, ry: 0.25, c: [59, 130, 246], a: 0.3 },
      ];
      const base = [6, 7, 18];
      for (let y = 0; y < lh; y++) {
        for (let x = 0; x < lw; x++) {
          const u = x / lw;
          const v = y / lh;
          let R = base[0], G = base[1], Bc = base[2];
          const th = BAYER4[(y % 4) * 4 + (x % 4)];
          for (const b of blobs) {
            const dx = (u - b.x) / b.rx;
            const dy = (v - b.y) / b.ry;
            // wobbly edge so clouds aren't perfect ellipses
            const wob = 0.18 * Math.sin(u * 23 + b.x * 9) * Math.cos(v * 19 + b.y * 7);
            let f = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) + wob);
            f = Math.floor(f * 4 + th) / 4; // dither into 4 levels
            R += b.c[0] * f * b.a * 0.35; G += b.c[1] * f * b.a * 0.35; Bc += b.c[2] * f * b.a * 0.35;
          }
          const i = (y * lw + x) * 4;
          img.data[i] = Math.min(255, R); img.data[i + 1] = Math.min(255, G); img.data[i + 2] = Math.min(255, Bc); img.data[i + 3] = 255;
        }
      }
      lc.putImageData(img, 0, 0);

      const st = document.createElement('canvas');
      st.width = this.canvas.width; st.height = this.canvas.height;
      const c = st.getContext('2d');
      c.imageSmoothingEnabled = false;
      c.drawImage(low, 0, 0, lw * P * this.dpr, lh * P * this.dpr);
      c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

      // static stars
      const U = this.unit;
      const n = Math.round((this.w * this.h) / 2600);
      this.twinklers = [];
      for (let i = 0; i < n; i++) {
        const x = Math.floor((r() * this.w) / U) * U;
        const y = Math.floor((r() * this.h) / U) * U;
        const k = r();
        const color = k < 0.7 ? '#e8ecff' : k < 0.85 ? '#a5c8ff' : k < 0.95 ? '#ffe6b0' : '#d8b4fe';
        if (r() < 0.06) { this.twinklers.push({ x, y, color, phase: r() * 6.28, speed: 0.6 + r() * 1.6, big: r() < 0.4 }); continue; }
        c.globalAlpha = 0.25 + r() * 0.6;
        c.fillStyle = color;
        c.fillRect(x, y, U, U);
      }
      c.globalAlpha = 1;
      this.drawPlanet(c);
      this.staticLayer = st;
      this.shooting = null;
      this.draw(0);
    }

    // Small ringed pixel planet, dithered shading.
    drawPlanet(c) {
      const R = 13; // radius in art pixels
      const P = 3; // css px per art pixel
      const cx = this.w - 150;
      const cy = 118;
      const light = [-0.6, -0.5];
      const bands = ['#6d4bd8', '#7c5ce6', '#5b3cc4', '#8f74f0', '#6343cf'];
      // ring (back half)
      const ring = (front) => {
        for (let a = 0; a < Math.PI * 2; a += 0.012) {
          const s = Math.sin(a);
          if ((s > 0) !== front) continue;
          for (let rr = R * 1.45; rr < R * 1.95; rr += 0.5) {
            const x = Math.cos(a) * rr;
            const y = s * rr * 0.3 - x * 0.18;
            c.fillStyle = rr < R * 1.62 ? 'rgba(244,208,255,0.55)' : 'rgba(190,160,255,0.35)';
            c.fillRect(cx + Math.round(x) * P, cy + Math.round(y) * P, P, P);
          }
        }
      };
      ring(false);
      for (let y = -R; y <= R; y++) {
        for (let x = -R; x <= R; x++) {
          const d = Math.hypot(x, y);
          if (d > R) continue;
          const nz = Math.sqrt(Math.max(0, 1 - (d / R) ** 2));
          let l = (-light[0] * x / R - light[1] * y / R + nz) / 1.9 + 0.1;
          l = Math.floor(l * 4 + BAYER4[((y + 32) % 4) * 4 + ((x + 32) % 4)]) / 4;
          const bi = Math.floor((y + R + 2 + Math.sin(x * 0.4) * 1.2) / 3.2);
          const band = bands[((bi % bands.length) + bands.length) % bands.length];
          const [r0, g0, b0] = hex(band);
          const k = 0.35 + l * 0.75;
          c.fillStyle = `rgb(${Math.min(255, r0 * k)},${Math.min(255, g0 * k)},${Math.min(255, b0 * k)})`;
          c.fillRect(cx + x * P, cy + y * P, P, P);
        }
      }
      ring(true);
    }

    draw(t) {
      const c = this.ctx;
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.drawImage(this.staticLayer, 0, 0);
      c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      const U = this.unit;
      for (const s of this.twinklers) {
        const a = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * s.speed + s.phase));
        c.globalAlpha = a;
        c.fillStyle = s.color;
        c.fillRect(s.x, s.y, U, U);
        if (s.big && a > 0.75) {
          c.globalAlpha = a * 0.5;
          c.fillRect(s.x - U, s.y, U, U); c.fillRect(s.x + U, s.y, U, U);
          c.fillRect(s.x, s.y - U, U, U); c.fillRect(s.x, s.y + U, U, U);
        }
      }
      c.globalAlpha = 1;
      // occasional shooting star
      if (!reduceMotion) {
        if (!this.shooting && Math.random() < 0.004) {
          this.shooting = { x: Math.random() * this.w * 0.7, y: Math.random() * this.h * 0.4, life: 1 };
        }
        const s = this.shooting;
        if (s) {
          for (let i = 0; i < 14; i++) {
            c.globalAlpha = s.life * (1 - i / 14);
            c.fillStyle = '#e8ecff';
            c.fillRect(Math.round((s.x - i * 4) / U) * U, Math.round((s.y - i * 2) / U) * U, U, U);
          }
          c.globalAlpha = 1;
          s.x += 26; s.y += 13; s.life -= 0.07;
          if (s.life <= 0) this.shooting = null;
        }
      }
    }
  }

  window.Cosmos = { Island, Starfield, TEX };
})();
