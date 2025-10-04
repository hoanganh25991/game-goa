import * as THREE from "../vendor/three/build/three.module.js";
import { COLOR, FX } from "./constants.js";
import { now } from "./utils.js";
import { handWorldPos, leftHandWorldPos } from "./entities.js";

// Normalize color inputs from various formats ("0x66ffc2", "#66ffc2", 0x66ffc2, 6750146)
function normalizeColor(c, fallback = COLOR.air) {
  try {
    if (typeof c === "number" && Number.isFinite(c)) return c >>> 0;
    if (typeof c === "string") {
      const s = c.trim();
      if (/^0x[0-9a-fA-F]{6}$/.test(s)) return Number(s);
      if (/^#[0-9a-fA-F]{6}$/.test(s)) return parseInt(s.slice(1), 16) >>> 0;
      if (/^[0-9a-fA-F]{6}$/.test(s)) return parseInt(s, 16) >>> 0;
    }
  } catch (_) {}
  return fallback >>> 0;
}

// Standalone ring factory (used by UI modules and effects)
export function createGroundRing(innerR, outerR, color, opacity = 0.6) {
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(innerR, outerR, 48),
    new THREE.MeshBasicMaterial({
      color: normalizeColor(color),
      transparent: true,
      opacity,
      side: THREE.FrontSide,
      depthWrite: false,
    })
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.02;
  return ring;
}

// Manages transient effects (lines, flashes) and indicator meshes (rings, pings)
export class EffectsManager {
  constructor(scene, opts = {}) {
    this.scene = scene;
    this.quality =
      (opts && opts.quality) ||
      (typeof localStorage !== "undefined"
        ? (JSON.parse(localStorage.getItem("goa.renderPrefs") || "{}").quality || "high")
        : "high");

    this.transient = new THREE.Group();
    scene.add(this.transient);

    this.indicators = new THREE.Group();
    scene.add(this.indicators);

    // Small pool of temporaries used by hot VFX paths to avoid per-frame allocations.
    // These are reused within each EffectsManager instance (safe as VFX creation is synchronous).
    this._tmpVecA = new THREE.Vector3();
    this._tmpVecB = new THREE.Vector3();
    this._tmpVecC = new THREE.Vector3();
    this._tmpVecD = new THREE.Vector3();
    this._tmpVecE = new THREE.Vector3();

    // Internal timed queue for cleanup and animations
    this.queue = []; // items: { obj, until, fade?, mat?, scaleRate? }
  }

  // ----- Indicator helpers -----
  spawnMovePing(point, color = COLOR.air) {
    const ring = createGroundRing(0.6, 0.85, color, 0.8);
    ring.position.set(point.x, 0.02, point.z);
    this.indicators.add(ring);
    this.queue.push({ obj: ring, until: now() + 0.8 * FX.timeScale, fade: true, mat: ring.material, scaleRate: 1.6 });
  }

  spawnTargetPing(entity, color = COLOR.darkAir) {
    if (!entity || !entity.alive) return;
    const p = entity.pos();
    const ring = createGroundRing(0.65, 0.9, color, 0.85);
    ring.position.set(p.x, 0.02, p.z);
    this.indicators.add(ring);
    this.queue.push({ obj: ring, until: now() + 0.7 * FX.timeScale, fade: true, mat: ring.material, scaleRate: 1.4 });
  }

  showNoTargetHint(player, radius) {
    const ring = createGroundRing(Math.max(0.1, radius - 0.2), radius + 0.2, 0xffa500, 0.35);
    const p = player.pos();
    ring.position.set(p.x, 0.02, p.z);
    this.indicators.add(ring);
    this.queue.push({ obj: ring, until: now() + 0.8 * FX.timeScale, fade: true, mat: ring.material });
    // subtle spark at player for feedback
    this.spawnStrike(player.pos(), 1.2, 0xffa500);
  }

  // ----- Projectile helpers -----
  // Air spear projectile that travels from source to target with vortex trail
  launchAirSpear(from, to, opts = {}) {
    const color = opts.color || COLOR.air;
    const size = opts.size || 0.4;
    const speed = opts.speed || 20;
    const trail = opts.trail !== false;
    
    const dir = this._tmpVecA.copy(to).sub(this._tmpVecB.copy(from));
    const distance = dir.length();
    const travelTime = distance / speed;
    
    // Create air spear with cylindrical vortex geometry
    const spearGeo = new THREE.SphereGeometry(size, 12, 12);
    const spearMat = new THREE.MeshBasicMaterial({ 
      color: normalizeColor(color), 
      transparent: true, 
      opacity: 0.7 
    });
    const spear = new THREE.Mesh(spearGeo, spearMat);
    spear.position.copy(from);
    
    // Add outer swirl layer for wind effect
    const swirlGeo = new THREE.SphereGeometry(size * 1.4, 12, 12);
    const swirlMat = new THREE.MeshBasicMaterial({ 
      color: 0xadd8e6, 
      transparent: true, 
      opacity: 0.3 
    });
    const swirl = new THREE.Mesh(swirlGeo, swirlMat);
    spear.add(swirl);
    
    this.transient.add(spear);
    
    const startTime = now();
    this.queue.push({
      obj: spear,
      until: startTime + travelTime * FX.timeScale,
      projectile: true,
      from: from.clone(),
      to: to.clone(),
      startTime,
      travelTime,
      mat: spearMat,
      glowMat: swirlMat,
      trail,
      trailColor: color,
      onComplete: opts.onComplete
    });
  }
  
  // Legacy alias for compatibility
  spawnFireball(from, to, opts = {}) {
    return this.launchAirSpear(from, to, opts);
  }

  // ----- Beam helpers -----
  castZephyrSurge(from, to, color = COLOR.air, life = 0.12) {
    // Avoid allocating temporary vectors for simple two-point lines by reusing instance temps.
    const p0 = this._tmpVecA.copy(from);
    const p1 = this._tmpVecB.copy(to);
    const geometry = new THREE.BufferGeometry().setFromPoints([p0, p1]);
    const material = new THREE.LineBasicMaterial({ color: normalizeColor(color), linewidth: 2 });
    const line = new THREE.Line(geometry, material);
    this.transient.add(line);
    const lifeMul = this.quality === "low" ? 0.7 : (this.quality === "medium" ? 0.85 : 1);
    this.queue.push({ obj: line, until: now() + life * lifeMul * FX.timeScale, fade: true, mat: material });
  }
  
  // Legacy alias
  spawnBeam(from, to, color = COLOR.air, life = 0.12) {
    return this.castZephyrSurge(from, to, color, life);
  }

  // Wind stream beam with flowing air currents (for continuous wind effects)
  generateWindStream(from, to, color = COLOR.air, life = 0.12, segments = 10, amplitude = 0.6) {
    // Use temporaries to compute dir/normal/up without allocations.
    const dir = this._tmpVecA.copy(to).sub(this._tmpVecB.copy(from));
    const normal = this._tmpVecC.set(-dir.z, 0, dir.x).normalize();
    const up = this._tmpVecD.set(0, 1, 0);
    const length = dir.length() || 1;

    // AIR EFFECT: Multiple passes with gradient colors (white core, pale blue edges)
    const airColors = [
      0xffffff,  // Bright white core
      0xc8f0ff,  // Pale cyan middle
      0x87ceeb,  // Sky blue outer
    ];
    
    const passes = this.quality === "low" ? 2 : (this.quality === "medium" ? 3 : 4);
    
    for (let pass = 0; pass < passes; pass++) {
      const points = [];
      const seg = Math.max(4, Math.round(segments * (this.quality === "low" ? 0.5 : (this.quality === "medium" ? 0.75 : 1))));
      const spreadMult = pass * 0.15; // Each pass spreads wider
      
      for (let i = 0; i <= seg; i++) {
        const t = i / segments;
        // build point into a temp vector - smoother curve for wind stream
        const pTmp = this._tmpVecE.copy(from).lerp(this._tmpVecB.copy(to), t);
        // Wavy wind pattern with turbulence
        const amp = Math.sin(Math.PI * t) * amplitude * (0.3 + spreadMult);
        const waveOffset = Math.sin(t * Math.PI * 3 + Date.now() * 0.01 + pass * 0.5) * amplitude * (0.2 + spreadMult);
        // Add turbulence for organic wind look
        const turbulence = (Math.random() - 0.5) * amplitude * (0.4 + spreadMult);
        const j1 = this._tmpVecA.copy(normal).multiplyScalar(waveOffset + turbulence);
        const j2 = this._tmpVecC.copy(up).multiplyScalar((Math.random() * 2 - 1) * amp * 0.6);
        pTmp.add(j1).add(j2);
        points.push(pTmp.clone());
      }

      const geometry = new THREE.BufferGeometry().setFromPoints(points);
      const colorIdx = Math.min(pass, airColors.length - 1);
      const airColor = airColors[colorIdx];
      const opacity = pass === 0 ? 0.6 : (0.4 - pass * 0.1); // More transparent for air
      const material = new THREE.LineBasicMaterial({ 
        color: normalizeColor(airColor), 
        transparent: true, 
        opacity: opacity,
        linewidth: 2
      });
      const line = new THREE.Line(geometry, material);
      this.transient.add(line);
      const lifeMul = this.quality === "low" ? 0.7 : (this.quality === "medium" ? 0.85 : 1);
      this.queue.push({ obj: line, until: now() + life * lifeMul * FX.timeScale, fade: true, mat: material });
    }

    // Air particles and mist drifting
    const particleCount = this.quality === "low" ? 2 : (this.quality === "medium" ? 4 : 6);
    for (let i = 0; i < particleCount; i++) {
      const t = Math.random();
      const particlePos = from.clone().lerp(to, t);
      // Particles drift and swirl
      const particleEnd = particlePos.clone().add(up.clone().multiplyScalar(0.5 + Math.random() * 1.5));
      particleEnd.add(normal.clone().multiplyScalar((Math.random() - 0.5) * 0.8));
      const g2 = new THREE.BufferGeometry().setFromPoints([particlePos, particleEnd]);
      const particleColor = Math.random() > 0.5 ? 0xc8f0ff : 0xadd8e6;
      const m2 = new THREE.LineBasicMaterial({ color: normalizeColor(particleColor), transparent: true, opacity: 0.5 });
      const l2 = new THREE.Line(g2, m2);
      this.transient.add(l2);
      const lifeMul = this.quality === "low" ? 0.7 : (this.quality === "medium" ? 0.85 : 1);
      this.queue.push({ obj: l2, until: now() + life * lifeMul * (0.8 + Math.random() * 0.4) * FX.timeScale, fade: true, mat: m2 });
    }
  }
  
  // Legacy alias
  spawnFireStream(from, to, color = COLOR.air, life = 0.12, segments = 10, amplitude = 0.6) {
    return this.generateWindStream(from, to, color, life, segments, amplitude);
  }

  // Auto-scaling multi-pass wind stream for thickness by distance (wind beam/continuous air flow)
  spawnWindStreamAuto(from, to, color = COLOR.wind, life = 0.12) {
    const dir = to.clone().sub(from);
    const length = dir.length() || 1;
    const normal = new THREE.Vector3(-dir.z, 0, dir.x).normalize();
    const up = new THREE.Vector3(0, 1, 0);

    const segments = Math.max(8, Math.min(18, Math.round(8 + length * 0.5)));
    const seg = Math.max(6, Math.round(segments * (this.quality === "low" ? 0.5 : (this.quality === "medium" ? 0.75 : 1))));
    const amplitude = Math.min(1.0, 0.25 + length * 0.02);

    // AIR EFFECT: Gradient from bright cyan core to pale blue edges
    const windColors = [
      0xc8f0ff,  // Bright cyan core
      0xadd8e6,  // Light blue
      0x87ceeb,  // Sky blue
      0xb0e0e6,  // Powder blue outer
    ];

    const countCap = this.quality === "low" ? 2 : (this.quality === "medium" ? 3 : 4);
    const passes = Math.min(countCap, windColors.length);

    for (let n = 0; n < passes; n++) {
      const pts = [];
      const spreadMult = n * 0.2; // Each pass spreads wider for volumetric wind
      
      for (let i = 0; i <= seg; i++) {
        const t = i / segments;
        const pTmp = this._tmpVecE.copy(from).lerp(this._tmpVecB.copy(to), t);
        // Organic wavy pattern with turbulence
        const amp = Math.sin(Math.PI * t) * amplitude * (0.6 + spreadMult);
        const wavePhase = t * Math.PI * 2 + n * 0.5 + Date.now() * 0.008;
        const wave = Math.sin(wavePhase) * amplitude * (0.4 + spreadMult);
        // Add random turbulence for wind flow
        const turbulence = (Math.random() - 0.5) * amplitude * (0.3 + spreadMult);
        const j1 = this._tmpVecA.copy(normal).multiplyScalar(wave * (0.9 + n * 0.1) + turbulence);
        const j2 = this._tmpVecC.copy(up).multiplyScalar((Math.random() * 2 - 1) * amp * 0.5);
        pTmp.add(j1).add(j2);
        pts.push(pTmp.clone());
      }
      const g = new THREE.BufferGeometry().setFromPoints(pts);
      const windColor = windColors[n];
      const opacity = n === 0 ? 0.9 : Math.max(0.4, (0.75 - n * 0.15));
      const m = new THREE.LineBasicMaterial({ 
        color: normalizeColor(windColor), 
        transparent: true, 
        opacity,
        linewidth: 2
      });
      const l = new THREE.Line(g, m);
      this.transient.add(l);
      const lifeMul = this.quality === "low" ? 0.7 : (this.quality === "medium" ? 0.85 : 1);
      this.queue.push({ obj: l, until: now() + life * lifeMul * FX.timeScale, fade: true, mat: m });
    }

    // Air particles and wisps along the beam
    const particleCount = this.quality === "low" ? 3 : (this.quality === "medium" ? 5 : 8);
    for (let i = 0; i < particleCount; i++) {
      const t = Math.random();
      const particlePos = from.clone().lerp(to, t);
      // Particles rise and drift randomly
      const particleEnd = particlePos.clone().add(up.clone().multiplyScalar(0.6 + Math.random() * 1.8));
      particleEnd.add(normal.clone().multiplyScalar((Math.random() - 0.5) * 1.2));
      const g2 = new THREE.BufferGeometry().setFromPoints([particlePos, particleEnd]);
      const particleColor = Math.random() > 0.6 ? 0xc8f0ff : (Math.random() > 0.5 ? 0x87ceeb : 0xadd8e6);
      const m2 = new THREE.LineBasicMaterial({ color: normalizeColor(particleColor), transparent: true, opacity: 0.75 });
      const l2 = new THREE.Line(g2, m2);
      this.transient.add(l2);
      const lifeMul = this.quality === "low" ? 0.7 : (this.quality === "medium" ? 0.85 : 1);
      this.queue.push({ obj: l2, until: now() + life * lifeMul * (0.7 + Math.random() * 0.5) * FX.timeScale, fade: true, mat: m2 });
    }
  }

  // Legacy alias for backward compatibility
  spawnFireStreamAuto(from, to, color = COLOR.wind, life = 0.12) {
    return this.spawnWindStreamAuto(from, to, color, life);
  }

  // Turbulent wind path with multiple passes for chaotic air flow
  generateTurbulentPath(from, to, color = COLOR.air, life = 0.08, passes = 2) {
    for (let i = 0; i < passes; i++) {
      this.generateWindStream(from, to, color, life, 6, 0.2);
    }
  }
  
  // Legacy alias for compatibility
  spawnArcNoisePath(from, to, color = COLOR.air, life = 0.08, passes = 2) {
    return this.generateTurbulentPath(from, to, color, life, passes);
  }

  // ----- Impact helpers -----
  // Air impact ripple on ground
  generateImpactRipple(center, color = COLOR.air) {
    const ring = createGroundRing(0.2, 0.55, color, 0.4);
    ring.position.set(center.x, 0.02, center.z);
    this.indicators.add(ring);
    this.queue.push({ obj: ring, until: now() + 0.22 * FX.timeScale, fade: true, mat: ring.material, scaleRate: 1.3 });
  }
  
  // Legacy alias for compatibility
  spawnHitDecal(center, color = COLOR.air) {
    return this.generateImpactRipple(center, color);
  }

  // AIR BURST: Expanding gust of wind with swirling air particles
  emitGustBurst(point, radius = 2, color = COLOR.air) {
    // AIR GUST: Multiple layered wind streams erupting from ground with gradient colors
    const airColors = [
      0xffffff,  // Bright white core
      0xc8f0ff,  // Pale cyan
      0xadd8e6,  // Light blue
      0x87ceeb,  // Sky blue outer
    ];
    
    const gustPasses = this.quality === "low" ? 2 : (this.quality === "medium" ? 3 : 4);
    
    // Main air gust with multiple passes for wind volume
    for (let i = 0; i < gustPasses; i++) {
      const from = point.clone().add(new THREE.Vector3(
        (Math.random() - 0.5) * 0.3 * i, 
        0.1, 
        (Math.random() - 0.5) * 0.3 * i
      ));
      const to = point.clone().add(new THREE.Vector3(
        (Math.random() - 0.5) * 0.5 * i, 
        6 + Math.random() * 2, 
        (Math.random() - 0.5) * 0.5 * i
      ));
      const gustColor = airColors[Math.min(i, airColors.length - 1)];
      this.castZephyrSurge(from, to, gustColor, 0.15);
    }

    // Radial wind bursts (outward and upward like pressure wave)
    const burstCount = this.quality === "low" ? 3 : (this.quality === "medium" ? 6 : 8);
    for (let i = 0; i < burstCount; i++) {
      const ang = (i / burstCount) * Math.PI * 2 + Math.random() * 0.5;
      const r = radius * (0.5 + Math.random() * 0.5);
      const p2 = point.clone().add(new THREE.Vector3(
        Math.cos(ang) * r, 
        0.8 + Math.random() * 1.5, 
        Math.sin(ang) * r
      ));
      const burstColor = Math.random() > 0.5 ? 0xc8f0ff : 0xadd8e6;
      this.castZephyrSurge(point.clone().add(new THREE.Vector3(0, 0.2, 0)), p2, burstColor, 0.12);
    }
    
    // Air particles drifting upward from impact point
    const particleCount = this.quality === "low" ? 4 : (this.quality === "medium" ? 8 : 12);
    for (let i = 0; i < particleCount; i++) {
      const ang = Math.random() * Math.PI * 2;
      const r = Math.random() * radius * 0.5;
      const particleStart = point.clone().add(new THREE.Vector3(
        Math.cos(ang) * r, 
        0.1, 
        Math.sin(ang) * r
      ));
      const particleEnd = particleStart.clone().add(new THREE.Vector3(
        (Math.random() - 0.5) * 1.5,
        2 + Math.random() * 3,
        (Math.random() - 0.5) * 1.5
      ));
      const particleColor = Math.random() > 0.6 ? 0xffffff : (Math.random() > 0.5 ? 0xc8f0ff : 0xadd8e6);
      this.castZephyrSurge(particleStart, particleEnd, particleColor, 0.1 + Math.random() * 0.1);
    }
  }
  
  // Legacy alias for compatibility
  spawnStrike(point, radius = 2, color = COLOR.air) {
    return this.emitGustBurst(point, radius, color);
  }
  
  // Expanding aerial shockwave ring (scales and fades) - air pressure wave
  emitAerialShockwave(center, radius = 6, color = COLOR.air, duration = 0.35, width = 0.6, opacity = 0.45) {
    try {
      const ring = createGroundRing(Math.max(0.05, radius - width * 0.5), radius + width * 0.5, color, opacity);
      ring.position.set(center.x, 0.02, center.z);
      this.indicators.add(ring);
      // Scale out over time; fade handled by update loop
      this.queue.push({ obj: ring, until: now() + duration * FX.timeScale, fade: true, mat: ring.material, scaleRate: 1.0 });
    } catch (_) {}
  }
  
  // Legacy alias for compatibility
  spawnRingPulse(center, radius = 6, color = COLOR.air, duration = 0.35, width = 0.6, opacity = 0.45) {
    return this.emitAerialShockwave(center, radius, color, duration, width, opacity);
  }

  // Vortex cage of swirling air columns for "Wind Prison" and similar effects
  generateJetstreamBarrier(center, radius = 12, color = COLOR.air, duration = 0.6, bars = 12, height = 2.2) {
    try {
      const g = new THREE.Group();
      const mats = [];
      const h = Math.max(1.4, height);
      const yMid = h * 0.5;
      const r = Math.max(1, radius);
      const col = normalizeColor(color);
      for (let i = 0; i < Math.max(6, bars); i++) {
        const ang = (i / Math.max(6, bars)) * Math.PI * 2;
        const x = center.x + Math.cos(ang) * r;
        const z = center.z + Math.sin(ang) * r;
        const geo = new THREE.CylinderGeometry(0.06, 0.06, h, 6);
        const mat = new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.65 });
        const m = new THREE.Mesh(geo, mat);
        m.position.set(x, yMid, z);
        g.add(m);
        mats.push(mat);
      }
      // Ground ring tying the barrier together
      const baseRing = createGroundRing(Math.max(0.2, r - 0.25), r + 0.25, col, 0.3);
      baseRing.position.set(center.x, 0.02, center.z);
      g.add(baseRing);
      mats.push(baseRing.material);

      this.transient.add(g);
      this.queue.push({ obj: g, until: now() + duration * FX.timeScale, fade: true, mats });
    } catch (_) {}
  }
  
  // Legacy alias for compatibility
  spawnCage(center, radius = 12, color = COLOR.air, duration = 0.6, bars = 12, height = 2.2) {
    return this.generateJetstreamBarrier(center, radius, color, duration, bars, height);
  }

  // Zephyr aura bubble that follows an entity and gently pulses with wind
  generateZephyrAura(entity, color = COLOR.air, duration = 6, radius = 1.7) {
    try {
      const mat = new THREE.MeshBasicMaterial({ color: normalizeColor(color), transparent: true, opacity: 0.18, wireframe: true });
      const bubble = new THREE.Mesh(new THREE.SphereGeometry(radius, 24, 16), mat);
      const p = entity.pos();
      bubble.position.set(p.x, 1.1, p.z);
      this.transient.add(bubble);
      this.queue.push({
        obj: bubble,
        until: now() + duration * FX.timeScale,
        fade: true,
        mat,
        follow: entity,
        followYOffset: 1.1,
        pulseAmp: 0.06,
        pulseRate: 3.5,
        baseScale: 1
      });
    } catch (_) {}
  }
  
  // Legacy alias for compatibility
  spawnShieldBubble(entity, color = COLOR.air, duration = 6, radius = 1.7) {
    return this.generateZephyrAura(entity, color, duration, radius);
  }

  // Cyclone vortex disc hovering over an area (rotates and fades) - swirling air current
  createCyclone(center, radius = 12, color = COLOR.air, duration = 6, height = 3.6) {
    try {
      const thick = Math.max(0.6, radius * 0.08);
      const torus = new THREE.Mesh(
        new THREE.TorusGeometry(Math.max(2, radius * 0.8), thick * 0.5, 12, 32),
        new THREE.MeshBasicMaterial({ color: normalizeColor(color), transparent: true, opacity: 0.15 })
      );
      torus.position.set(center.x, height, center.z);
      torus.rotation.x = Math.PI / 2; // lie flat like a cyclone disc
      this.transient.add(torus);
      this.queue.push({ obj: torus, until: now() + duration * FX.timeScale, fade: true, mat: torus.material, spinRate: 0.6 });
    } catch (_) {}
  }
  
  // Legacy alias for compatibility
  spawnStormCloud(center, radius = 12, color = COLOR.air, duration = 6, height = 3.6) {
    return this.createCyclone(center, radius, color, duration, height);
  }

  // Orbiting air wisps around an entity for a short duration
  generateWindWisps(entity, color = COLOR.air, opts = {}) {
    try {
      const count = Math.max(1, opts.count ?? 4);
      const r = Math.max(0.4, opts.radius ?? 1.2);
      const duration = Math.max(0.2, opts.duration ?? 1.0);
      const size = Math.max(0.06, opts.size ?? 0.16);
      const rate = Math.max(0.5, opts.rate ?? 4.0);

      const group = new THREE.Group();
      const children = [];
      for (let i = 0; i < count; i++) {
        const orb = new THREE.Mesh(
          new THREE.SphereGeometry(size, 10, 10),
          new THREE.MeshBasicMaterial({ color: normalizeColor(color), transparent: true, opacity: 0.7 })
        );
        group.add(orb);
        children.push(orb);
      }
      const p = entity.pos();
      group.position.set(p.x, 0, p.z);
      this.transient.add(group);
      this.queue.push({
        obj: group,
        until: now() + duration * FX.timeScale,
        fade: true,
        follow: entity,
        followYOffset: 0,
        orbitChildren: children,
        orbitR: r,
        orbitRate: rate,
        orbitYOffset: 1.2
      });
    } catch (_) {}
  }
  
  // Legacy alias for compatibility
  spawnOrbitingOrbs(entity, color = COLOR.air, opts = {}) {
    return this.generateWindWisps(entity, color, opts);
  }

  // Air wisp flash at hand position
  generateHandGust(player, left = false) {
    const p = left ? leftHandWorldPos(player) : handWorldPos(player);
    const s = new THREE.Mesh(
      new THREE.SphereGeometry(0.28, 12, 12),
      new THREE.MeshBasicMaterial({ color: COLOR.air, transparent: true, opacity: 0.7 })
    );
    s.position.copy(p);
    this.transient.add(s);
    this.queue.push({ obj: s, until: now() + 0.12 * FX.timeScale, fade: true, mat: s.material, scaleRate: 1.8 });
  }
  
  // Legacy alias for compatibility
  spawnHandFlash(player, left = false) {
    return this.generateHandGust(player, left);
  }

  // Colored variant for skill-tinted air wisps
  generateHandGustColored(player, color = COLOR.air, left = false) {
    const p = left ? leftHandWorldPos(player) : handWorldPos(player);
    const s = new THREE.Mesh(
      new THREE.SphereGeometry(0.28, 12, 12),
      new THREE.MeshBasicMaterial({ color: normalizeColor(color), transparent: true, opacity: 0.75 })
    );
    s.position.copy(p);
    this.transient.add(s);
    this.queue.push({ obj: s, until: now() + 0.14 * FX.timeScale, fade: true, mat: s.material, scaleRate: 2.0 });
  }
  
  // Legacy alias for compatibility
  spawnHandFlashColored(player, color = COLOR.air, left = false) {
    return this.generateHandGustColored(player, color, left);
  }

  /**
   * Spawn a small floating damage text at world position.
   * amount may be a number or string. Color is a hex number.
   */
  spawnDamagePopup(worldPos, amount, color = 0xffe1e1) {
    // Throttle popups on lower qualities to reduce CanvasTexture churn
    const q = this.quality || "high";
    if (q === "low" && Math.random() > 0.3) return;
    if (q === "medium" && Math.random() > 0.6) return;
    if (!worldPos) return;
    const text = String(Math.floor(Number(amount) || amount));
    const w = 160;
    const h = 64;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    // Background transparent
    ctx.clearRect(0, 0, w, h);
    // Shadow / stroke for readability
    ctx.font = "bold 36px Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const hex = (color >>> 0).toString(16).padStart(6, "0");
    ctx.lineWidth = 8;
    ctx.strokeStyle = "rgba(0,0,0,0.6)";
    ctx.strokeText(text, w / 2, h / 2);
    ctx.fillStyle = `#${hex}`;
    ctx.fillText(text, w / 2, h / 2);

    const tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: true });
    const spr = new THREE.Sprite(mat);

    // Scale sprite so it's readable in world units
    const scaleBase = 0.8;
    const scale = scaleBase + Math.min(2.0, text.length * 0.08);
    spr.scale.set(scale * (w / 128), scale * (h / 64), 1);
    spr.position.set(worldPos.x, worldPos.y + 2.4, worldPos.z);

    this.transient.add(spr);
    this.queue.push({
      obj: spr,
      until: now() + 1.0 * FX.popupDurationScale,
      fade: true,
      mat: mat,
      velY: 0.9,
      map: tex,
    });
  }

  // Hand wind swirls around hand anchor (air wisps/currents)
  generateHandWindSwirl(player, left = false, strength = 1) {
    if (!player) return;
    const origin = left ? leftHandWorldPos(player) : handWorldPos(player);
    const qMul = this.quality === "low" ? 0.4 : (this.quality === "medium" ? 0.6 : 1);
    const count = Math.max(1, Math.round((2 + Math.random() * 2 * strength) * qMul));
    for (let i = 0; i < count; i++) {
      const dir = new THREE.Vector3((Math.random() - 0.5), (Math.random() - 0.2), (Math.random() - 0.5)).normalize();
      const len = 0.35 + Math.random() * 0.5 * strength;
      const to = origin.clone().add(dir.multiplyScalar(len));
      // Air wisps/currents
      this.castZephyrSurge(origin.clone(), to, COLOR.air, 0.06);
    }
  }
  
  // Legacy alias for compatibility
  spawnHandCrackle(player, left = false, strength = 1) {
    return this.generateHandWindSwirl(player, left, strength);
  }

  // Short arc connecting both hands (wind stream between hands)
  generateHandWindLink(player, life = 0.08) {
    if (!player) return;
    const a = handWorldPos(player);
    const b = leftHandWorldPos(player);
    this.generateWindStream(a, b, COLOR.air, life);
  }
  
  // Legacy alias for compatibility
  spawnHandLink(player, life = 0.08) {
    return this.generateHandWindLink(player, life);
  }

  // ----- Advanced Air Effects -----
  
  // Wind trail following hero movement (for dash skills)
  generateWindTrail(from, to, color = COLOR.air, duration = 0.5) {
    const dir = this._tmpVecA.copy(to).sub(this._tmpVecB.copy(from));
    const length = dir.length();
    const segments = Math.max(4, Math.round(length * 2));
    
    // Create flowing wind ribbon
    const points = [];
    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const p = this._tmpVecC.copy(from).lerp(this._tmpVecD.copy(to), t);
      // Add slight wave to trail
      p.y += Math.sin(t * Math.PI * 2) * 0.2;
      points.push(p.clone());
    }
    
    const geometry = new THREE.BufferGeometry().setFromPoints(points);
    const material = new THREE.LineBasicMaterial({ 
      color: normalizeColor(color), 
      transparent: true, 
      opacity: 0.6 
    });
    const line = new THREE.Line(geometry, material);
    this.transient.add(line);
    this.queue.push({ obj: line, until: now() + duration * FX.timeScale, fade: true, mat: material });
  }
  
  // Pressure wave rippling along ground
  ripplePressureWave(center, radius = 8, color = COLOR.air, duration = 0.6) {
    const rings = this.quality === "low" ? 2 : (this.quality === "medium" ? 3 : 4);
    for (let i = 0; i < rings; i++) {
      setTimeout(() => {
        this.emitAerialShockwave(center, radius * 0.3, color, duration * 0.8, 0.4, 0.35);
      }, i * 150);
    }
  }
  
  // Downward air surge from above (skyfall current)
  invokeSkyfallCurrent(center, radius = 3, color = COLOR.air, height = 12) {
    const beamCount = this.quality === "low" ? 4 : (this.quality === "medium" ? 6 : 8);
    for (let i = 0; i < beamCount; i++) {
      const ang = (i / beamCount) * Math.PI * 2;
      const r = Math.random() * radius;
      const from = new THREE.Vector3(
        center.x + Math.cos(ang) * r,
        height,
        center.z + Math.sin(ang) * r
      );
      const to = new THREE.Vector3(
        center.x + Math.cos(ang) * r * 0.5,
        0.1,
        center.z + Math.sin(ang) * r * 0.5
      );
      this.generateWindStream(from, to, color, 0.3, 8, 0.4);
    }
    // Ground impact ring
    this.emitAerialShockwave(center, radius, color, 0.4, 0.5, 0.5);
  }
  
  // Apply drift state visual (floating/suspended effect)
  applyDriftState(entity, color = COLOR.air, duration = 2) {
    if (!entity) return;
    // Floating particles around entity
    this.generateWindWisps(entity, color, { count: 6, radius: 1.5, duration, size: 0.12, rate: 3 });
    // Subtle upward wind streams
    const p = entity.pos();
    for (let i = 0; i < 3; i++) {
      const ang = (i / 3) * Math.PI * 2;
      const from = p.clone().add(new THREE.Vector3(Math.cos(ang) * 0.8, 0, Math.sin(ang) * 0.8));
      const to = from.clone().add(new THREE.Vector3(0, 2, 0));
      this.castZephyrSurge(from, to, color, 0.2);
    }
  }
  
  // Eye of the Storm ultimate effect
  spawnEyeOfStorm(center, radius = 15, color = COLOR.air, duration = 5) {
    // Central vortex column
    this.createCyclone(center, radius * 0.6, color, duration, 4);
    
    // Outer swirling wind streams
    const streamCount = this.quality === "low" ? 8 : (this.quality === "medium" ? 12 : 16);
    const interval = setInterval(() => {
      for (let i = 0; i < 2; i++) {
        const ang = Math.random() * Math.PI * 2;
        const r = radius * (0.7 + Math.random() * 0.3);
        const from = new THREE.Vector3(
          center.x + Math.cos(ang) * r,
          Math.random() * 3,
          center.z + Math.sin(ang) * r
        );
        const to = new THREE.Vector3(
          center.x + Math.cos(ang + Math.PI * 0.3) * r * 0.5,
          Math.random() * 4,
          center.z + Math.sin(ang + Math.PI * 0.3) * r * 0.5
        );
        this.generateWindStream(from, to, color, 0.4, 6, 0.8);
      }
    }, 200);
    
    setTimeout(() => clearInterval(interval), duration * 1000);
    
    // Ground pressure rings pulsing
    for (let i = 0; i < duration * 2; i++) {
      setTimeout(() => {
        this.emitAerialShockwave(center, radius * 0.8, color, 0.5, 0.8, 0.3);
      }, i * 500);
    }
  }
  
  // Drift form ultimate - continuous flowing aura
  invokeDriftForm(entity, color = COLOR.air, duration = 5) {
    if (!entity) return;
    // Continuous wind aura
    this.generateZephyrAura(entity, color, duration, 2.2);
    
    // Flowing wind trails that follow movement
    const interval = setInterval(() => {
      if (!entity || !entity.alive) {
        clearInterval(interval);
        return;
      }
      const p = entity.pos();
      const offset = new THREE.Vector3(
        (Math.random() - 0.5) * 2,
        Math.random() * 2,
        (Math.random() - 0.5) * 2
      );
      const from = p.clone().add(offset);
      const to = from.clone().add(new THREE.Vector3(
        (Math.random() - 0.5) * 1.5,
        Math.random() * 1.5,
        (Math.random() - 0.5) * 1.5
      ));
      this.castZephyrSurge(from, to, color, 0.3);
    }, 100);
    
    setTimeout(() => clearInterval(interval), duration * 1000);
  }

  // ----- Frame update -----
  update(t, dt) {
    // Adaptive VFX throttling based on FPS to reduce draw calls on low-end devices
    let fps = 60;
    try { fps = (window.__perfMetrics && window.__perfMetrics.fps) ? window.__perfMetrics.fps : (1000 / Math.max(0.001, (window.__perfMetrics && window.__perfMetrics.avgMs) || 16.7)); } catch (_) {}
    const __fadeBoost = fps < 20 ? 2.4 : (fps < 28 ? 1.8 : (fps < 40 ? 1.25 : 1));
    try {
      const maxAllowed = fps < 20 ? 28 : (fps < 28 ? 42 : (fps < 40 ? 80 : 120));
      if (this.queue.length > maxAllowed) {
        const toCull = Math.min(this.queue.length - maxAllowed, Math.floor(this.queue.length * 0.2));
        // Mark a subset to end soon; disposal occurs below when t >= until
        for (let k = 0; k < toCull; k++) {
          const idx = (k % this.queue.length);
          const e = this.queue[idx];
          if (e) e.until = Math.min(e.until || (t + 0.3), t + 0.12);
        }
      }
    } catch (_) {}

    for (let i = this.queue.length - 1; i >= 0; i--) {
      const e = this.queue[i];

      // Projectile motion (fireballs, etc.)
      if (e.projectile && e.obj && e.obj.position) {
        const elapsed = t - e.startTime;
        const progress = Math.min(1, elapsed / e.travelTime);
        
        // Lerp position from start to end
        const newPos = this._tmpVecA.copy(e.from).lerp(this._tmpVecB.copy(e.to), progress);
        e.obj.position.copy(newPos);
        
        // Add slight wobble for organic fire movement
        const wobble = Math.sin(t * 15) * 0.1;
        e.obj.position.y += wobble;
        
        // Spawn air trail particles
        if (e.trail && this.quality !== "low" && Math.random() > 0.6) {
          const trailPos = e.obj.position.clone();
          const trailEnd = trailPos.clone().add(new THREE.Vector3(
            (Math.random() - 0.5) * 0.3,
            -0.2 - Math.random() * 0.3,
            (Math.random() - 0.5) * 0.3
          ));
          this.castZephyrSurge(trailPos, trailEnd, e.trailColor || COLOR.air, 0.08);
        }
        
        // Check if reached destination
        if (progress >= 1 && e.onComplete) {
          try { e.onComplete(e.to); } catch (_) {}
        }
      }

      // Vertical motion for popups
      if (e.velY && e.obj && e.obj.position) {
        e.obj.position.y += e.velY * dt;
      }

      // Optional animated scaling (for pings)
      if (e.scaleRate && e.obj && e.obj.scale) {
        const s = 1 + (e.scaleRate || 0) * dt * FX.scaleRateScale;
        e.obj.scale.multiplyScalar(s);
      }

      // Follow an entity (for bubbles/rings that should stick to a unit)
      if (e.follow && e.obj && typeof e.follow.pos === "function") {
        const p = e.follow.pos();
        try { e.obj.position.set(p.x, (e.followYOffset ?? e.obj.position.y), p.z); } catch (_) {}
      }

      // Pulsing scale (breathing bubble, buff auras)
      if (e.pulseAmp && e.obj && e.obj.scale) {
        const base = e.baseScale || 1;
        const rate = (e.pulseRate || 3) * FX.pulseRateScale;
        const amp = e.pulseAmp || 0.05;
        const s2 = base * (1 + Math.sin(t * rate) * amp);
        try { e.obj.scale.set(s2, s2, s2); } catch (_) {}
      }

      // Spin rotation (e.g., storm cloud disc)
      if (e.spinRate && e.obj && e.obj.rotation) {
        try { e.obj.rotation.y += (e.spinRate || 0) * dt * FX.spinRateScale; } catch (_) {}
      }

      // Orbiting orbs around a followed entity
      if (e.orbitChildren && e.obj) {
        const cnt = e.orbitChildren.length || 0;
        e.orbitBase = (e.orbitBase || 0) + (e.orbitRate || 4) * dt * FX.orbitRateScale;
        const base = e.orbitBase || 0;
        const r = e.orbitR || 1.2;
        const y = e.orbitYOffset ?? 1.2;
        for (let i = 0; i < cnt; i++) {
          const child = e.orbitChildren[i];
          if (!child) continue;
          const ang = base + (i * Math.PI * 2) / Math.max(1, cnt);
          try { child.position.set(Math.cos(ang) * r, y, Math.sin(ang) * r); } catch (_) {}
        }
      }

      if (e.fade) {
        const fadeOne = (m) => {
          if (!m) return;
          m.opacity = m.opacity ?? 1;
          m.transparent = true;
          m.opacity = Math.max(0, m.opacity - dt * 1.8 * FX.fadeSpeedScale * __fadeBoost);
        };
        if (e.mat) fadeOne(e.mat);
        if (e.mats && Array.isArray(e.mats)) e.mats.forEach(fadeOne);
      }

      if (t >= e.until) {
        // Remove from either transient or indicators group if present
        this.transient.remove(e.obj);
        this.indicators.remove(e.obj);
        // Dispose recursively
        const disposeMat = (m) => {
          try { if (m && m.map) m.map.dispose?.(); } catch (_) {}
          try { m && m.dispose?.(); } catch (_) {}
        };
        const disposeObj = (o) => {
          try { o.geometry && o.geometry.dispose?.(); } catch (_) {}
          try {
            if (Array.isArray(o.material)) o.material.forEach(disposeMat);
            else disposeMat(o.material);
          } catch (_) {}
        };
        try {
          if (e.obj && typeof e.obj.traverse === "function") {
            e.obj.traverse(disposeObj);
          } else {
            disposeObj(e.obj);
          }
        } catch (_) {}
        this.queue.splice(i, 1);
      }
    }
  }
}