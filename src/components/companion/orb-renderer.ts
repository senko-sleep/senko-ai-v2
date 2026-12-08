/**
 * Draws the companion: a glassy orb with a living nebula inside, a thin-film iridescent rim,
 * soft bloom and expressive eyes. Everything is procedural (one fragment shader), so every
 * frame is new: no sprites, no prerecorded loops.
 */

export interface OrbLook {
  time: number;
  /** Body scale on x and y (squash and stretch). */
  sx: number;
  sy: number;
  /** Edge ripple strength (excitement, impacts). */
  wobble: number;
  /** Tilt of the body in radians (leans into motion). */
  tilt: number;
  /** Where the eyes look, -1..1. */
  lookX: number;
  lookY: number;
  /** 0 closed .. 1 open, per eye. */
  openL: number;
  openR: number;
  /** 0 round eyes .. 1 happy arcs (^ ^). */
  smile: number;
  /** Eye size multiplier (surprise makes them big). */
  eyeScale: number;
  /** -1..1: one brow up, one down (confusion). */
  skew: number;
  /** 0..1 mouth opening when it speaks. */
  mouth: number;
  /** Inner swirl speed and glow. */
  energy: number;
  /** Overall brightness (dim while asleep). */
  bright: number;
  /** 0..1 pink cheeks. */
  blush: number;
  /** 0..1 angry eyes (inner corners cut down) and a throbbing anger mark. */
  anger: number;
  /** 0..1 sad eyes (outer corners droop). */
  sad: number;
  /** 0..1 heart-shaped eyes. */
  love: number;
  /** Resting mouth: -1 frown .. 1 smile, and how visible it is. */
  curve: number;
  mouthShow: number;
  /** A tear sliding down (0..1 progress), or below 0 for none. */
  tear: number;
  /** The bubble reaches toward something: direction (radians, body frame) and amount 0..1. */
  pointDir: number;
  pointAmt: number;
  /** 0..1 flat upper lids (drowsy, smug). */
  lid: number;
  /** -1..1 lopsided mouth (a smirk). */
  smirk: number;
  /** 0..1 spiral eyes. */
  dizzy: number;
  /** 0..1 agent gear: visor, scanning light and a HUD ring. */
  agent: number;
  /** 0..1 the right eye closes in a happy arc. */
  wink: number;
  /** 0..1 eyes squeezed shut into "> <" (flustered, ">///<"). */
  squeeze: number;
  /** 0..1 round reading glasses (while it looks things up). */
  glasses: number;
  /** 0..1 a nightcap and a few stars (bedtime stories). */
  cap: number;
  /** Body size (0 while popped, 1 normally). */
  bodyS: number;
  /** Burst ring progress 0..1, or below 0 for none. */
  popRing: number;
  /** Canvas half-size measured in body radii. */
  view: number;
  /** Up to 8 droplets [x, y, radius] in body radii from the center (y up). Radius 0 = unused. */
  drops: Float32Array;
  colors: [number, number, number][];
}

const VERT = `attribute vec2 p; varying vec2 uv; void main(){ uv = p; gl_Position = vec4(p, 0.0, 1.0); }`;

const FRAG = `
precision highp float;
varying vec2 uv;
uniform float t, wob, tilt, openL, openR, smile, eyeS, skew, mouth, energy, bright, aspect;
uniform float blush, anger, sadness, love, curve, mouthShow, tear, pointDir, pointAmt;
uniform float lid, smirk, dizzy, agent, wink, bodyS, popRing, view, glasses, cap, squeeze;
uniform vec3 drops[8];
uniform vec2 scale, look;
uniform vec3 cA, cB, cC;

float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p){ float v = 0.0, a = 0.5; for (int i = 0; i < 4; i++) { v += a * noise(p); p = p * 2.03 + 7.1; a *= 0.5; } return v; }

// Rounded vertical capsule.
float capsule(vec2 p, float h, float r){ p.y -= clamp(p.y, -h, h); return length(p) - r; }
// Arc ("^") for happy eyes.
float arc(vec2 p, float r, float w){ p.y += r * 0.55; float d = abs(length(p) - r) - w; return p.y < r * 0.15 ? max(d, -(p.y - r * 0.15)) : d; }

float dot2(vec2 v){ return dot(v, v); }
// Heart, tip at the origin, about 1 unit tall.
float heart(vec2 p){
  p.x = abs(p.x);
  if (p.y + p.x > 1.0) return sqrt(dot2(p - vec2(0.25, 0.75))) - 0.35355;
  return sqrt(min(dot2(p - vec2(0.0, 1.0)), dot2(p - 0.5 * max(p.x + p.y, 0.0)))) * sign(p.x - p.y);
}

float box(vec2 p, vec2 b, float r){ vec2 d = abs(p) - b + r; return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r; }
// A "<" chevron opening to the right (mirror x for ">"), for squeezed-shut eyes.
float chevron(vec2 p){
  vec2 a = vec2(-0.075, 0.0), b1 = vec2(0.06, 0.07), b2 = vec2(0.06, -0.07);
  vec2 pa = p - a;
  vec2 e1 = b1 - a, e2 = b2 - a;
  float d1 = length(pa - e1 * clamp(dot(pa, e1) / dot(e1, e1), 0.0, 1.0));
  float d2 = length(pa - e2 * clamp(dot(pa, e2) / dot(e2, e2), 0.0, 1.0));
  return min(d1, d2) - 0.024;
}
// Spiral for dizzy eyes.
float spiral(vec2 p, float t){
  float r = length(p), a = atan(p.y, p.x);
  float k = 40.0;
  float d = abs(mod(r * k - a + t * 9.0 + 3.14159, 6.28318) - 3.14159) / k - 0.011;
  return max(d, r - 0.13);
}

vec3 thinFilm(float x){ return 0.5 + 0.5 * cos(6.28318 * (vec3(0.0, 0.33, 0.67) + x)); }

float smin(float a, float b, float k){ float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0); return mix(b, a, h) - k * h * (1.0 - h); }

// The whole liquid: the body (with its breathing, wobbly edge) melted together with any droplets.
// Distances are in body radii. Also hands back the body's own frame for the face and interior.
float field(vec2 wp, out vec2 qo, out float ro, out float ao){
  float c = cos(tilt), s = sin(tilt);
  vec2 q = mat2(c, -s, s, c) * wp;
  q /= scale;
  q /= max(bodyS, 0.001);
  float ang = atan(q.y, q.x);
  // A soft, living edge: slow breathing ripples plus impact wobble.
  float edge = 1.0 + 0.011 * sin(ang * 3.0 + t * 1.3) + 0.007 * sin(ang * 5.0 - t * 1.7)
             + wob * (0.03 * sin(ang * 3.0 + t * 8.0) + 0.012 * sin(ang * 5.0 - t * 10.0))
             // A little nub that reaches toward whatever it's pointing at.
             + pointAmt * 0.26 * pow(max(cos(ang - pointDir), 0.0), 16.0) * (1.0 + 0.08 * sin(t * 7.0));
  float r = length(q) / edge;
  qo = q; ro = r; ao = ang;
  float d = bodyS > 0.004 ? (r - 1.0) * bodyS * min(scale.x, scale.y) : 10.0;
  for (int i = 0; i < 8; i++) {
    if (drops[i].z > 0.002) d = smin(d, length(wp - drops[i].xy) - drops[i].z, mix(0.48, 0.3, step(bodyS, 0.99)));
  }
  return d;
}

void main(){
  vec2 wp = uv * vec2(aspect, 1.0) * view;
  vec2 q; float r, ang;
  float dd = field(wp, q, r, ang);
  // Surface slope (for lighting the merged liquid shape).
  vec2 q2; float r2, a2;
  float ge = 0.012;
  vec2 grad = vec2(field(wp + vec2(ge, 0.0), q2, r2, a2) - dd, field(wp + vec2(0.0, ge), q2, r2, a2) - dd) / ge;
  float rE = 1.0 + dd;

  // Bloom outside the body, colored by the rim lights.
  vec3 rimCol = mix(cA, cB, 0.5 + 0.5 * sin(ang + t * 0.6));
  rimCol = mix(rimCol, cC, 0.5 + 0.5 * sin(ang * 2.0 - t * 0.9));
  // A soft halo: it starts below the rim and falls off gently, so the edge never reads as a neon line.
  float glow = exp(-max(rE - 1.0, 0.0) * 7.0) * (0.22 + 0.28 * energy) * smoothstep(0.97, 1.0, rE);
  vec3 col = rimCol * glow;
  float alpha = glow * 0.55;

  // Popping: a bright ring races outward and fades.
  if (popRing >= 0.0 && popRing < 1.0) {
    float rd = abs(length(wp) - (0.55 + popRing * 1.35)) - 0.035 * (1.0 - popRing);
    float pring = smoothstep(0.014, -0.004, rd) * (1.0 - popRing);
    col += (vec3(0.9) + rimCol) * pring * 0.7;
    alpha = max(alpha, pring * 0.85);
  }

  // Agent gear: a dashed HUD ring orbiting just outside the body.
  float gear = agent * smoothstep(0.6, 0.95, bodyS);
  if (gear > 0.01 && r >= 1.0) {
    float d1 = abs(r - 1.13) - 0.014;
    float dash1 = step(0.42, fract(ang * 0.95493 + t * 0.18));
    float d2 = abs(r - 1.23) - 0.009;
    float dash2 = step(0.7, fract(ang * 1.4324 - t * 0.27));
    float ring = smoothstep(0.01, -0.004, d1) * dash1 + smoothstep(0.01, -0.004, d2) * dash2 * 0.7;
    vec3 hud = vec3(0.45, 0.9, 1.0);
    col += hud * ring * gear;
    alpha = max(alpha, ring * gear * 0.9);
  }

  if (rE < 1.0) {
    float z = sqrt(max(1.0 - rE * rE, 0.0));
    vec3 n = normalize(vec3(normalize(grad + 1e-5) * rE, z));
    float edgeF = 1.0 - n.z;
    float fres = pow(edgeF, 2.2);
    // Interior: a dark glass core with a slow nebula that swirls faster when it thinks.
    vec2 w = q * 1.6;
    float swirl = t * (0.12 + energy * 0.35);
    w = mat2(cos(swirl + r * 2.0), -sin(swirl + r * 2.0), sin(swirl + r * 2.0), cos(swirl + r * 2.0)) * w;
    float neb = fbm(w * 1.4 + vec2(t * 0.05, -t * 0.04));
    vec3 deep = mix(vec3(0.025, 0.04, 0.085), mix(cB, cC, neb) * 0.9, smoothstep(0.2, 0.9, neb) * (0.6 + 0.35 * energy));
    // A warm heart low in the body and a cool one high up: depth inside the glass.
    deep += cA * 0.32 * smoothstep(0.75, 0.0, length(q - vec2(0.15, -0.35)));
    deep += cB * 0.22 * smoothstep(0.8, 0.0, length(q - vec2(-0.2, 0.3)));
    // Thin-film iridescence on the rim, shifting with angle and time like a soap bubble.
    vec3 film = thinFilm(fres * 1.3 + ang * 0.16 + t * 0.05);
    vec3 rim = mix(rimCol, film, 0.45) * (smoothstep(0.3, 0.98, edgeF) * 0.95 + fres * 0.75) * (0.9 + energy * 0.45);
    col = deep + rim;
    // Light from the upper left: a broad sheen and a sharp glint.
    vec3 L = normalize(vec3(-0.6, 0.72, 0.42));
    vec3 H = normalize(L + vec3(0, 0, 1));
    col += vec3(1.0) * pow(max(dot(n, H), 0.0), 60.0) * 0.9;
    col += vec3(0.8, 0.85, 1.0) * smoothstep(0.5, 0.0, length(q - vec2(-0.48, 0.5))) * 0.10;
    // Reflection of the room: a faint arc along the lower edge.
    col += film * smoothstep(0.08, 0.0, abs(r - 0.86)) * smoothstep(-0.2, -0.75, q.y) * 0.22;

    // A soap-bubble window reflection along the upper left.
    float win = smoothstep(0.035, 0.0, abs(r - 0.82)) * smoothstep(0.35, 0.85, dot(normalize(q), normalize(vec2(-0.75, 0.66))));
    col += vec3(0.9, 0.95, 1.0) * win * 0.45;

    // Eyes.
    vec2 e = q - vec2(look.x * 0.16, 0.06 + look.y * 0.12);
    float es = 0.95 * eyeS;
    vec2 pl = (e - vec2(-0.27, 0.06 * skew)) / es;
    vec2 pr = (e - vec2(0.27, -0.06 * skew)) / es;
    float hl = max(0.012, 0.105 * openL), hr = max(0.012, 0.105 * openR);
    float roundL = capsule(pl, hl, 0.074), roundR = capsule(pr, hr, 0.074);
    // Nearly closed eyes are a soft line, not a dot.
    float lineL = capsule(pl.yx, 0.055, 0.02), lineR = capsule(pr.yx, 0.055, 0.02);
    roundL = mix(lineL, roundL, smoothstep(0.05, 0.4, openL));
    roundR = mix(lineR, roundR, smoothstep(0.05, 0.4, openR));
    // In agent gear the eyes go squarer, like readouts.
    roundL = mix(roundL, box(pl, vec2(0.085, hl * 0.8 + 0.05), 0.03), agent * 0.75);
    roundR = mix(roundR, box(pr, vec2(0.085, hr * 0.8 + 0.05), 0.03), agent * 0.75);
    // Heavy lids flatten the tops (drowsy, smug).
    float lidY = mix(0.2, -0.02, lid); // 0.2 sits just above the eye: no lid at all
    roundL = max(roundL, pl.y - lidY); roundR = max(roundR, pr.y - lidY);
    // Anger cuts the inner top corners down; sadness lets the outer corners droop.
    float cutA = mix(2.0, 0.03, anger), cutS = mix(2.0, 0.05, sadness);
    roundL = max(roundL, pl.y - (cutA - 0.8 * pl.x)); roundR = max(roundR, pr.y - (cutA + 0.8 * pr.x));
    roundL = max(roundL, pl.y - (cutS + 0.6 * pl.x)); roundR = max(roundR, pr.y - (cutS - 0.6 * pr.x));
    float happyL = arc(pl - vec2(0.0, 0.02), 0.1, 0.03), happyR = arc(pr - vec2(0.0, 0.02), 0.1, 0.03);
    float dl = mix(roundL, happyL, smile), dr = mix(roundR, happyR, max(smile, wink));
    float hs = 0.21 * (1.0 + 0.09 * sin(t * 7.0));
    dl = mix(dl, heart(pl / hs + vec2(0.0, 0.5)) * hs, love);
    dr = mix(dr, heart(pr / hs + vec2(0.0, 0.5)) * hs, love);
    // Squeezed shut: ">" on the left, "<" on the right.
    dl = mix(dl, chevron(pl * vec2(-1.0, 1.0)), squeeze);
    dr = mix(dr, chevron(pr), squeeze);
    dl = mix(dl, spiral(pl, t), dizzy);
    dr = mix(dr, spiral(pr * vec2(-1.0, 1.0), t), dizzy);
    float d = min(dl, dr);
    float eye = smoothstep(0.012, -0.004, d);
    float eyeGlow = exp(-max(d, 0.0) * 28.0) * 0.6;
    vec3 eyeCol = mix(vec3(1.0), mix(cA, cB, 0.5) * 1.6, 0.12);
    eyeCol = mix(eyeCol, vec3(1.0, 0.42, 0.66), love * 0.85);
    eyeCol = mix(eyeCol, vec3(1.0, 0.82, 0.78), anger * 0.4);
    eyeCol = mix(eyeCol, vec3(0.62, 0.96, 1.0), agent * 0.55);
    col = mix(col, eyeCol, eye) + mix(cA, cB, 0.5) * eyeGlow * 0.45;
    float feat = eye;

    // Agent visor: a glassy band across the eyes with a light sweeping through it.
    if (agent > 0.01) {
      float vy = 0.07 + look.y * 0.12;
      float band = smoothstep(0.165, 0.145, abs(q.y - vy)) * smoothstep(0.86, 0.78, abs(q.x - look.x * 0.1));
      float sweep = smoothstep(0.05, 0.0, abs(q.x - sin(t * 1.7) * 0.62)) * band;
      float edgeLine = smoothstep(0.006, 0.0, abs(abs(q.y - vy) - 0.155)) * smoothstep(0.86, 0.78, abs(q.x - look.x * 0.1));
      vec3 vis = vec3(0.25, 0.75, 1.0);
      col = mix(col, col * 0.55 + vis * 0.22, band * agent * (1.0 - eye));
      col += vis * (sweep * 0.5 + edgeLine * 0.6) * agent;
    }

    // Cheeks: a soft pink glow with tiny blush strokes.
    vec2 ch = q - vec2(look.x * 0.14, look.y * 0.1);
    vec2 c1 = (ch - vec2(-0.37, -0.1)) * vec2(1.0, 1.7), c2 = (ch - vec2(0.37, -0.1)) * vec2(1.0, 1.7);
    float cheek = smoothstep(0.17, 0.0, length(c1)) + smoothstep(0.17, 0.0, length(c2));
    float strokes = smoothstep(0.32, 0.1, abs(fract((ch.x * 0.8 + ch.y) * 22.0) - 0.5)) * (smoothstep(0.11, 0.04, length(c1)) + smoothstep(0.11, 0.04, length(c2)));
    float bl = clamp(cheek * 0.85 + strokes * 0.6, 0.0, 1.0) * blush;
    col = mix(col, vec3(1.0, 0.42, 0.6), bl);
    feat = max(feat, bl * 0.8);

    // A tear rolling down from the left eye.
    if (tear >= 0.0) {
      vec2 tp = q - vec2(-0.38 + look.x * 0.16, -0.02 - tear * 0.5 + look.y * 0.12);
      float dropD = length(vec2(tp.x, tp.y > 0.0 ? tp.y * 0.5 : tp.y)) - 0.032;
      float drop = smoothstep(0.008, -0.004, dropD) * (1.0 - smoothstep(0.7, 1.0, tear));
      col = mix(col, vec3(0.72, 0.88, 1.0), drop * 0.9);
      feat = max(feat, drop);
    }

    // The anger mark: four little arcs throbbing on the upper right of the body.
    if (anger > 0.01) {
      vec2 am = (q - vec2(0.46, 0.46)) / (1.0 + 0.12 * sin(t * 10.0));
      vec2 aq = abs(am);
      float ring = abs(length(aq - vec2(0.085)) - 0.055) - 0.012;
      ring = max(ring, max(aq.x, aq.y) - 0.085);
      float mark = smoothstep(0.008, -0.004, ring) * anger;
      col = mix(col, vec3(1.0, 0.28, 0.3), mark);
      feat = max(feat, mark);
    }

    // Mouth: a small glowing oval that opens with the voice.
    vec2 mp = (q - vec2(look.x * 0.12, -0.24 + look.y * 0.08)) / vec2(0.075 + mouth * 0.04, 0.012 + mouth * 0.07);
    float m = smoothstep(1.05, 0.85, length(mp)) * step(0.02, mouth);
    col = mix(col, vec3(1.0, 0.92, 0.95), m * 0.9);
    feat = max(feat, m * 0.9);

    // Resting mouth: a small curve that smiles, frowns, or wobbles when sad.
    vec2 mq = q - vec2(look.x * 0.12, -0.25 + look.y * 0.08);
    float mw = 0.08;
    float mx = clamp(mq.x, -mw, mw);
    float my = curve * 0.055 * ((mx * mx) / (mw * mw) - 0.4) + sadness * 0.008 * sin(mx * 70.0 + t * 3.0)
             + smirk * 0.35 * (mx + mw) * smoothstep(-mw, mw, mx) + dizzy * 0.01 * sin(mx * 90.0 - t * 8.0);
    float dm = length(vec2(mq.x - mx, mq.y - my)) - 0.013;
    float ml = smoothstep(0.008, -0.004, dm) * mouthShow * (1.0 - step(0.02, mouth));
    col = mix(col, vec3(1.0, 0.93, 0.96), ml * 0.9);
    feat = max(feat, ml * 0.9);

    // Like a bubble, the middle is the clearest part; the face stays solid.
    float a = smoothstep(1.0, 0.965, rE);
    alpha = max(alpha, max(a * (0.66 + fres * 0.34), feat * a));
  }
  // Accessories ride on the body (they tilt and squash with it) and fade in and out.
  float wear = smoothstep(0.6, 0.95, bodyS);
  // Reading glasses: two round rims and a bridge, with a glint that slides across the lenses.
  if (glasses * wear > 0.01 && rE < 1.02) {
    vec2 gc = q - vec2(look.x * 0.09, 0.075 + look.y * 0.07);
    vec2 g1 = gc - vec2(-0.27, 0.0), g2 = gc - vec2(0.27, 0.0);
    float rim = min(abs(length(g1) - 0.18), abs(length(g2) - 0.18)) - 0.016;
    vec2 bp = gc - vec2(0.0, 0.035 - 0.02 * abs(gc.x) * 8.0);
    float bridge = max(abs(bp.y) - 0.012, abs(gc.x) - 0.095);
    float frame = smoothstep(0.008, -0.004, min(rim, bridge)) * glasses * wear;
    float lens = (smoothstep(0.185, 0.165, length(g1)) + smoothstep(0.185, 0.165, length(g2)));
    float glint = smoothstep(0.022, 0.0, abs(gc.x + gc.y * 0.9 - 0.62 * sin(t * 0.8) + 0.05)) * lens;
    col = mix(col, col * 0.9 + vec3(0.55, 0.62, 0.8) * 0.08, lens * glasses * wear * 0.6);
    col += vec3(0.85, 0.92, 1.0) * glint * glasses * wear * 0.35;
    col = mix(col, vec3(0.98, 0.86, 0.66), frame * 0.92);
    alpha = max(alpha, frame);
  }
  // Nightcap: a soft floppy cone with a fluffy band and pompom, and a few stars twinkling near it.
  if (cap * wear > 0.01) {
    float tip = sin(t * 1.3) * 0.04;
    // It rises off the crown to a soft peak, then flops over to the right.
    vec2 A = vec2(-0.08, 0.86), C = vec2(0.22, 1.42), B = vec2(0.86, 1.08 + tip);
    vec2 p1 = q - A, e1 = C - A;
    float h1 = clamp(dot(p1, e1) / dot(e1, e1), 0.0, 1.0);
    float s1 = length(p1 - e1 * h1) - mix(0.5, 0.2, h1);
    vec2 p2 = q - C, e2 = B - C;
    float h2 = clamp(dot(p2, e2) / dot(e2, e2), 0.0, 1.0);
    float s2 = length(p2 - e2 * h2) - mix(0.2, 0.06, h2);
    float cone = smin(s1, s2, 0.12);
    float h = mix(h1 * 0.5, 0.5 + h2 * 0.5, step(s2, s1));
    // The brim follows the curve of the head.
    float brimY = 0.6 + 0.08 * q.x + 0.1 * (1.0 - q.x * q.x / 0.64);
    float dome = max(r - 1.035, brimY - q.y);
    float body = min(max(cone, brimY - 0.04 - q.y), dome);
    float band = max(abs(q.y - brimY) - 0.065, r - 1.08);
    vec2 pp = q - (B + vec2(0.05, -0.08));
    float fluff = 0.012 * sin(atan(pp.y, pp.x) * 9.0 + t);
    float pom = length(pp) - 0.12 - fluff;
    float stripes = smoothstep(0.35, 0.65, fract(h * 4.0 + q.x * 0.6));
    vec3 capCol = mix(vec3(0.24, 0.24, 0.55), vec3(0.32, 0.3, 0.66), stripes) * (0.85 + 0.25 * smoothstep(-0.4, 0.6, q.x - q.y + 1.0));
    vec3 fluffCol = vec3(0.86, 0.84, 0.93);
    float mBody = smoothstep(0.01, -0.004, body) * cap * wear;
    float mBand = smoothstep(0.01, -0.004, band) * cap * wear;
    float mPom = smoothstep(0.01, -0.004, pom) * cap * wear;
    col = mix(col, capCol, mBody);
    col = mix(col, fluffCol * (0.88 + 0.12 * noise(q * 40.0)), max(mBand, mPom));
    alpha = max(alpha, max(mBody, max(mBand, mPom)));
    // Stars.
    for (int i = 0; i < 3; i++) {
      float fi = float(i);
      vec2 sp = q - vec2(-0.95 + fi * 0.32, 1.05 - fi * 0.28 + sin(t * 0.7 + fi) * 0.04);
      float tw = 0.5 + 0.5 * sin(t * 2.3 + fi * 2.1);
      vec2 sa = abs(sp);
      float star = smoothstep(0.012, 0.0, min(sa.x * 6.0 + sa.y, sa.y * 6.0 + sa.x) - 0.05 * tw - 0.012);
      col += vec3(1.0, 0.92, 0.7) * star * cap * wear;
      alpha = max(alpha, star * cap * wear * 0.9);
    }
  }
  col *= bright;
  gl_FragColor = vec4(col * alpha + col * (1.0 - alpha) * 0.0, alpha);
}`;

export class OrbRenderer {
  private gl: WebGLRenderingContext;
  private prog: WebGLProgram;
  private u: Record<string, WebGLUniformLocation | null> = {};
  readonly ok: boolean;

  constructor(private canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl", { premultipliedAlpha: true, alpha: true, antialias: true, powerPreference: "low-power" });
    if (!gl) { this.ok = false; this.gl = null as never; this.prog = null as never; return; }
    this.gl = gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "shader");
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || "link");
    this.prog = prog;
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    for (const name of ["t", "wob", "tilt", "openL", "openR", "smile", "eyeS", "skew", "mouth", "energy", "bright", "aspect", "scale", "look", "cA", "cB", "cC",
      "blush", "anger", "sadness", "love", "curve", "mouthShow", "tear", "pointDir", "pointAmt", "lid", "smirk", "dizzy", "agent", "wink", "bodyS", "popRing", "view", "drops", "glasses", "cap", "squeeze"]) {
      this.u[name] = gl.getUniformLocation(prog, name);
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.ok = true;
  }

  /** Match the drawing buffer to the element size at the given pixel ratio (the quality tier). */
  resize(cssSize: number, ratio: number) {
    const px = Math.max(32, Math.round(cssSize * ratio));
    if (this.canvas.width !== px) { this.canvas.width = px; this.canvas.height = px; }
  }

  draw(o: OrbLook) {
    if (!this.ok) return;
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const f = (n: string, v: number) => gl.uniform1f(this.u[n], v);
    f("t", o.time); f("wob", o.wobble); f("tilt", o.tilt);
    f("openL", o.openL); f("openR", o.openR); f("smile", o.smile); f("eyeS", o.eyeScale); f("skew", o.skew);
    f("mouth", o.mouth); f("energy", o.energy); f("bright", o.bright); f("aspect", 1);
    f("blush", o.blush); f("anger", o.anger); f("sadness", o.sad); f("love", o.love);
    f("curve", o.curve); f("mouthShow", o.mouthShow); f("tear", o.tear); f("pointDir", o.pointDir); f("pointAmt", o.pointAmt);
    f("lid", o.lid); f("smirk", o.smirk); f("dizzy", o.dizzy); f("agent", o.agent); f("wink", o.wink); f("glasses", o.glasses); f("cap", o.cap); f("squeeze", o.squeeze);
    f("bodyS", o.bodyS); f("popRing", o.popRing); f("view", o.view);
    gl.uniform3fv(this.u.drops, o.drops);
    gl.uniform2f(this.u.scale, o.sx, o.sy);
    gl.uniform2f(this.u.look, o.lookX, o.lookY);
    gl.uniform3fv(this.u.cA, o.colors[0]); gl.uniform3fv(this.u.cB, o.colors[1]); gl.uniform3fv(this.u.cC, o.colors[2]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  dispose() {
    if (!this.ok) return;
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
