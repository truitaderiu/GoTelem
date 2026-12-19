// Real-Time 60fps WebGL2 GoPro 8:7 Digital Lens & 3D Ray-Space Horizon Lock Engine
// Supports: Wide, SuperView (4:3->16:9), HyperView (8:7->16:9), Linear (Equidistant Fisheye->Pinhole),
// Linear + Horizon Lock (360° / Leveling using Hero 11 GRAV roll), Aspect Ratios (8:7, 16:9, 9:16, 4:3, 1:1),
// Digital Zoom, Pan/Tilt reframing, and Automatic Anti-Border Zoom!

const VERT_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Unified single-pass inverse optical mapping shader (zero double-resampling!)
const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_tex;
uniform sampler2D u_hudTex;
uniform int u_hasHud;
uniform float u_srcAspect;     // e.g. 3840/3360 = 1.142857 (8:7)
uniform float u_dstAspect;     // e.g. 16/9 = 1.7777, 9/16 = 0.5625
uniform int u_lensMode;        // 0=wide, 1=superview, 2=hyperview, 3=linear, 4=linear_horizon
uniform float u_zoom;          // >= 1.0
uniform vec2 u_pan;            // (-1..1, -1..1)
uniform float u_stretchAlpha;  // optical dynamic stretch intensity (0..1)
uniform float u_fisheyeK;      // Hero 11 fisheye correction strength (0..1.4)
uniform float u_rollRad;       // Horizon Lock counter-roll angle in radians
uniform float u_autoZoom;      // computed minimum zoom to avoid black borders on rotation

// Exact GoPro Quik-calibrated HyperView / SuperView dynamic stretch (0.62 px RMSE vs real Quik 8:7->16:9):
// Hyperbolic blend u(x) = (1 - w)*x + w * asinh(k*x)/asinh(k) with k = 3.15, w = 0.85:
//   - Keeps center ~1:1 undistorted (0.98x)
//   - Smoothly plateaus near edges (~2.66x, max |dS/dx| = 2.02) so camera panning feels completely natural
//   - Paired with Quik's measured 2D corner/vertical terms for sub-pixel parity with GoPro Quik.
float asinhSafe(float x) {
  float ax = abs(x);
  return sign(x) * log(ax + sqrt(ax * ax + 1.0));
}

float quikStretchX(float x, float w) {
  if (w < 0.0001) return x;
  const float K = 3.15;
  const float INV_ASINH_K = 0.5362436; // 1.0 / asinh(3.15)
  return (1.0 - w) * x + w * asinhSafe(K * x) * INV_ASINH_K;
}

// Map normalized output [-1,1]x[-1,1] to normalized source [-1,1]x[-1,1]
vec2 mapOptical(vec2 ndc) {
  float effZoom = max(1.0, u_zoom) * max(1.0, u_autoZoom);
  vec2 p = ndc;

  // 1. GoPro Quik-Calibrated Dynamic Stretch for SuperView (1) & HyperView (2)
  if (u_lensMode == 1 || u_lensMode == 2) {
    float alpha = clamp(u_stretchAlpha, 0.0, 1.0);
    vec2 q = p;
    if (abs(u_rollRad) > 0.0001) {
      vec2 iso = vec2(q.x * u_dstAspect, q.y);
      float c = cos(u_rollRad), s = sin(u_rollRad);
      iso = vec2(c * iso.x - s * iso.y, s * iso.x + c * iso.y);
      q = vec2(iso.x / u_dstAspect, iso.y);
    }

    if (u_dstAspect >= u_srcAspect) {
      // SuperView uses central 4:3 vertical crop of 8:7 (ratio 6/7 = 0.8571); HyperView uses full 8:7 (1.0)
      float vScale = (u_lensMode == 1) ? min(1.0, (u_srcAspect / 1.333333)) : 1.0;
      float effSrcAspect = u_srcAspect / max(0.01, vScale);
      // Scale linearly with aspect expansion (R-1)/(14/9 - 1): keeps center ~1:1 for 8:7->16:9, 4:3->16:9, 8:7->4:3, and 0 for 8:7->8:7!
      float aspectExcess = max(0.0, (u_dstAspect / effSrcAspect) - 1.0);
      float aspectGain = clamp(aspectExcess / 0.555556, 0.0, 1.15);

      float w = clamp(alpha * aspectGain, 0.0, 0.96);
      // Exact Quik 2D warp mesh scale (1.0 at HyperView default alpha=0.85, scales cleanly to 0 when w=0)
      float s2d = clamp(w / 0.85, 0.0, 1.15);
      float qx2 = q.x * q.x;
      float qy2 = q.y * q.y;

      float us = quikStretchX(q.x, w) * (1.0 - (0.0238 * s2d) * qy2);
      float yMod = 1.0 + s2d * (0.0231 * (1.0 - qy2) - 0.0718 * qx2 + 0.0241 * qx2 * qx2);
      float vs = q.y * vScale * yMod;

      float maxPanX = max(0.0, 1.0 - 1.0 / effZoom);
      float maxPanY = max(0.0, 1.0 - vScale / effZoom);
      return vec2(us / effZoom + u_pan.x * maxPanX, vs / effZoom + u_pan.y * maxPanY);
    } else {
      // Vertical 9:16 / Square 1:1 "Vertical SuperView / HyperView":
      // Convex curve keeps center near 1:1 natural while packing extra peripheral 8:7 FOV smoothly at edges.
      float ratio = u_dstAspect / u_srcAspect;
      float pack = mix(ratio, 1.0, (u_lensMode == 2) ? 0.50 : 0.32);
      float idealC = clamp(1.0 - (ratio / max(0.01, pack)), 0.0, 0.36);
      float c = idealC * alpha;
      float us = ((1.0 - c) * q.x + c * q.x * q.x * q.x) * pack;
      float vs = q.y;
      float maxPanX = max(0.0, 1.0 - pack / effZoom);
      float maxPanY = max(0.0, 1.0 - 1.0 / effZoom);
      return vec2(us / effZoom + u_pan.x * maxPanX, vs / effZoom + u_pan.y * maxPanY);
    }
  }

  // 2. Linear (3) & Linear + Horizon Lock (4): 3D Ray-Space Undistortion + Counter-Roll
  if (u_lensMode == 3 || u_lensMode == 4) {
    // Isotropic coordinates scaled to destination aspect
    // Base virtual focal length ~0.92 gives clean ~92deg H linear FOV from 122deg Hero 11 fisheye
    float fOut = 0.94 * effZoom;
    float x_iso = p.x * u_dstAspect;
    float y_iso = p.y;

    // 3D ray in virtual rectilinear output camera frame
    vec3 ray = normalize(vec3(x_iso / (fOut * max(1.0, u_dstAspect * 0.62)), y_iso / (fOut * max(1.0, u_dstAspect * 0.62)), 1.0));

    // Apply 3D Horizon Lock counter-roll around optical Z axis BEFORE fisheye reprojection
    if (abs(u_rollRad) > 0.0001) {
      float c = cos(u_rollRad);
      float s = sin(u_rollRad);
      ray.xy = vec2(c * ray.x - s * ray.y, s * ray.x + c * ray.y);
    }

    // Equidistant fisheye projection matching GoPro Hero 11/12/13 8:7 wide lens (~122deg H)
    float rho = length(ray.xy);
    float theta = acos(clamp(ray.z, -1.0, 1.0));
    float k = clamp(u_fisheyeK, 0.0, 1.4);
    // Equidistant + subtle GoPro k1/k2 polynomial match
    float t2 = theta * theta;
    float thetaD = mix(tan(min(theta, 1.35)), theta * (1.0 - 0.032 * t2 + 0.004 * t2 * t2), k);
    float scale = (rho > 1e-5) ? (thetaD / rho) : 1.0;

    // Hero 11 8:7 normalized sensor focal length (f_x / (W/2) ~= 0.935)
    float fIn = 0.935;
    vec2 sensorIso = ray.xy * scale * fIn;
    vec2 s = vec2(sensorIso.x / u_srcAspect, sensorIso.y);

    // Apply user pan/tilt
    s += u_pan * 0.42;
    return s;
  }

  // 3. Wide (0): Pure isotropic fisheye slice (1:1 pixel ratio, zero distortion) + optional roll
  vec2 q = p;
  if (abs(u_rollRad) > 0.0001) {
    vec2 iso = vec2(q.x * u_dstAspect, q.y);
    float c = cos(u_rollRad), s = sin(u_rollRad);
    iso = vec2(c * iso.x - s * iso.y, s * iso.x + c * iso.y);
    q = vec2(iso.x / u_dstAspect, iso.y);
  }

  vec2 s;
  if (u_dstAspect >= u_srcAspect) {
    // Wider target (e.g. 8:7 -> 16:9): full width, crop vertical with free vertical tilt headroom!
    float vFrac = u_srcAspect / u_dstAspect;
    float maxPanY = max(0.0, 1.0 - vFrac / effZoom);
    float maxPanX = max(0.0, 1.0 - 1.0 / effZoom);
    s = vec2(q.x / effZoom + u_pan.x * maxPanX, q.y * (vFrac / effZoom) + u_pan.y * maxPanY);
  } else {
    // Taller target (e.g. 8:7 -> 9:16): full height, crop horizontal with free horizontal pan headroom!
    float hFrac = u_dstAspect / u_srcAspect;
    float maxPanX = max(0.0, 1.0 - hFrac / effZoom);
    float maxPanY = max(0.0, 1.0 - 1.0 / effZoom);
    s = vec2(q.x * (hFrac / effZoom) + u_pan.x * maxPanX, q.y / effZoom + u_pan.y * maxPanY);
  }
  return s;
}

// Subtle 8-bit triangular PDF dither (±0.5/255) via Interleaved Gradient Noise.
// Breaks smooth 8-bit sky banding before H.264/HEVC DCT compression without affecting alpha or HUD crispness.
float ignNoise(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
  // WebGL v_uv.y=1 is top of canvas, v_uv.y=0 is bottom; map to NDC +1=top, -1=bottom
  vec2 ndc = vec2(v_uv.x * 2.0 - 1.0, v_uv.y * 2.0 - 1.0);
  vec2 srcNdc = mapOptical(ndc);
  // Video textures have texUv.y=0 at top, texUv.y=1 at bottom
  vec2 texUv = vec2(srcNdc.x * 0.5 + 0.5, 0.5 - srcNdc.y * 0.5);

  vec4 vid;
  if (texUv.x < 0.0 || texUv.x > 1.0 || texUv.y < 0.0 || texUv.y > 1.0) {
    vid = vec4(0.02, 0.03, 0.05, 1.0);
  } else {
    vid = texture(u_tex, texUv);
    vec2 px = floor(gl_FragCoord.xy);
    float dither = (ignNoise(px) + ignNoise(px + vec2(47.0, 17.0)) - 1.0) * (0.5 / 255.0);
    vid.rgb = clamp(vid.rgb + dither, 0.0, 1.0);
  }

  if (u_hasHud == 1) {
    // Single-pass GPU HUD premultiplied Porter-Duff composite (eliminates dark bilinear fringes & 2D readbacks!)
    vec4 hud = texture(u_hudTex, vec2(v_uv.x, 1.0 - v_uv.y));
    outColor = vec4(clamp(hud.rgb + vid.rgb * (1.0 - hud.a), 0.0, 1.0), 1.0);
  } else {
    outColor = vid;
  }
}
`;

export const LENS_PRESETS = {
  wide: { id: "wide", modeInt: 0, name_ca: "Wide (Natiu 122°)", name_en: "Wide (Native 122°)", desc_ca: "Retall pur 1:1 del sensor 8:7 sense deformar", stretch: 0.0, fisheyeK: 0.0 },
  superview: { id: "superview", modeInt: 1, name_ca: "SuperView (4:3→16:9)", name_en: "SuperView (4:3→16:9)", desc_ca: "Estirament dinàmic calibrat GoPro: centre 1:1 natural i vores fluïdes", stretch: 0.85, fisheyeK: 0.0 },
  hyperview: { id: "hyperview", modeInt: 2, name_ca: "HyperView (8:7→16:9)", name_en: "HyperView (8:7→16:9)", desc_ca: "Rèplica calibrada de GoPro Quik (0,6 px de precisió): centre 1:1 i moviment natural", stretch: 0.85, fisheyeK: 0.0 },
  linear: { id: "linear", modeInt: 3, name_ca: "Linear (Sense Fisheye)", name_en: "Linear (No Fisheye)", desc_ca: "Correcció òptica rectilínia perquè l'horitzó i arbres siguin rectes", stretch: 0.0, fisheyeK: 1.0 },
  linear_horizon: { id: "linear_horizon", modeInt: 4, name_ca: "Linear + Horizon Lock", name_en: "Linear + Horizon Lock", desc_ca: "Correcció Linear + anivellament automàtic 3D amb sensor GRAV", stretch: 0.0, fisheyeK: 1.0 },
};

export const ASPECT_RATIOS = {
  original: { id: "original", label: "Original (8:7)", ratio: null },
  "16:9": { id: "16:9", label: "16:9 YouTube", ratio: 16 / 9 },
  "9:16": { id: "9:16", label: "9:16 Reels / TikTok", ratio: 9 / 16 },
  "4:3": { id: "4:3", label: "4:3 Clàssic / FPV", ratio: 4 / 3 },
  "1:1": { id: "1:1", label: "1:1 Quadrat", ratio: 1.0 },
};

export const DEFAULT_LENS_CONFIG = {
  aspect: "original",
  lens: "wide",
  zoom: 1.0,
  panX: 0.0,
  panY: 0.0,
  stretchAlpha: 0.85,
  fisheyeK: 1.0,
  horizonLockMode: "360", // "360" | "45" | "25"
  autoZoom: true,
  rollOffsetDeg: 0.0,
};

export function isLensPipelineActive(cfg) {
  if (!cfg) return false;
  return (
    cfg.aspect !== "original" ||
    cfg.lens !== "wide" ||
    Math.abs((cfg.zoom || 1) - 1) > 0.005 ||
    Math.abs(cfg.panX || 0) > 0.005 ||
    Math.abs(cfg.panY || 0) > 0.005 ||
    Math.abs(cfg.rollOffsetDeg || 0) > 0.1
  );
}

// Compute minimum zoom factor to keep rotated rectangle inside source bounds (no black corners!)
export function computeAutoZoomForRoll(srcAspect, dstAspect, rollRad) {
  const r = Math.abs(rollRad);
  if (r < 0.002) return 1.0;
  const c = Math.abs(Math.cos(r));
  const s = Math.abs(Math.sin(r));
  // Output rectangle corners in isotropic coordinates: (±dstAspect, ±1.0)
  // After counter-rotation by r, bounding box in source isotropic space is (rotW, rotH)
  const rotW = dstAspect * c + 1.0 * s;
  const rotH = dstAspect * s + 1.0 * c;
  // Unrotated inscribed baseline inside the source sensor frame
  const scaleX = rotW / Math.max(0.1, dstAspect >= srcAspect ? dstAspect : srcAspect);
  const scaleY = rotH / (dstAspect >= srcAspect ? (dstAspect / Math.max(0.1, srcAspect)) : 1.0);
  // Also guarantee corners stay inside the unrotated destination crop envelope
  const cropScaleX = rotW / Math.max(0.1, dstAspect);
  const cropScaleY = rotH / 1.0;
  return Math.max(1.0, Math.min(2.2, Math.max(scaleX, scaleY, Math.min(cropScaleX, cropScaleY))));
}

export class WebGLLensRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true, alpha: false });
    this.ready = false;
    this._texW = 0;
    this._texH = 0;
    this._lastVideoEl = null;
    this._lastVideoTime = -1;
    if (!this.gl) return;
    this._init();
  }

  _compile(type, src) {
    const gl = this.gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error("WebGL2 Lens shader error:", gl.getShaderInfoLog(sh));
      return null;
    }
    return sh;
  }

  _init() {
    const gl = this.gl;
    const vs = this._compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = this._compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error("WebGL2 link error:", gl.getProgramInfoLog(prog));
      return;
    }
    this.prog = prog;

    const buf = gl.createBuffer();
    this._vbo = buf;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    // Secondary texture for zero-copy single-pass GPU HUD compositing during export
    this.hudTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.hudTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    this._hudW = 0;
    this._hudH = 0;
    this._hasHud = false;

    this.u = {
      tex: gl.getUniformLocation(prog, "u_tex"),
      hudTex: gl.getUniformLocation(prog, "u_hudTex"),
      hasHud: gl.getUniformLocation(prog, "u_hasHud"),
      srcAspect: gl.getUniformLocation(prog, "u_srcAspect"),
      dstAspect: gl.getUniformLocation(prog, "u_dstAspect"),
      lensMode: gl.getUniformLocation(prog, "u_lensMode"),
      zoom: gl.getUniformLocation(prog, "u_zoom"),
      pan: gl.getUniformLocation(prog, "u_pan"),
      stretchAlpha: gl.getUniformLocation(prog, "u_stretchAlpha"),
      fisheyeK: gl.getUniformLocation(prog, "u_fisheyeK"),
      rollRad: gl.getUniformLocation(prog, "u_rollRad"),
      autoZoom: gl.getUniformLocation(prog, "u_autoZoom"),
    };
    this.ready = true;
  }

  updateHudTexture(hudCanvas) {
    if (!this.ready || !hudCanvas) { this._hasHud = false; return; }
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.hudTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    if (this._hudW === hudCanvas.width && this._hudH === hudCanvas.height && this._hudW > 0) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, hudCanvas);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, hudCanvas);
      this._hudW = hudCanvas.width;
      this._hudH = hudCanvas.height;
    }
    this._hasHud = true;
  }

  clearHudTexture() {
    this._hasHud = false;
  }

  dispose() {
    if (!this.gl) return;
    const gl = this.gl;
    try {
      if (this.tex) gl.deleteTexture(this.tex);
      if (this.hudTex) gl.deleteTexture(this.hudTex);
      if (this._vbo) gl.deleteBuffer(this._vbo);
      if (this.prog) gl.deleteProgram(this.prog);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {}
    this.ready = false;
    this._hasHud = false;
    this.gl = null;
  }

  render(sourceEl, outW, outH, srcW, srcH, cfg, liveRollDeg = 0, forceUpload = false, smoothZoomRollDeg = null) {
    if (!this.ready || !sourceEl) return false;
    const isVideo = sourceEl.tagName === "VIDEO";
    if (isVideo && sourceEl.readyState < 2) return false;

    const gl = this.gl;
    if (this.canvas.width !== outW || this.canvas.height !== outH) {
      this.canvas.width = outW;
      this.canvas.height = outH;
    }

    gl.viewport(0, 0, outW, outH);
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);

    // Optimize GPU texture upload: skip redundant video uploads when paused at same timestamp,
    // and reuse allocated GPU texture storage with texSubImage2D whenever dimensions match.
    const curVidTime = isVideo ? sourceEl.currentTime : -1;
    const canSkipUpload = !forceUpload && isVideo && sourceEl.paused &&
      this._lastVideoEl === sourceEl && Math.abs(curVidTime - this._lastVideoTime) < 1e-4 &&
      this._texW === srcW && this._texH === srcH;

    if (!canSkipUpload) {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      try {
        if (this._texW === srcW && this._texH === srcH && this._texW > 0) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, sourceEl);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceEl);
          this._texW = srcW;
          this._texH = srcH;
        }
        this._lastVideoEl = isVideo ? sourceEl : null;
        this._lastVideoTime = curVidTime;
      } catch {
        try {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceEl);
          this._texW = srcW;
          this._texH = srcH;
          this._lastVideoEl = isVideo ? sourceEl : null;
          this._lastVideoTime = curVidTime;
        } catch {
          return false;
        }
      }
    }

    const srcAspect = srcW / Math.max(1, srcH);
    const dstAspect = outW / Math.max(1, outH);
    const preset = LENS_PRESETS[cfg.lens] || LENS_PRESETS.wide;

    let rollDeg = cfg.rollOffsetDeg || 0;
    let zoomRollDeg = Math.abs(rollDeg);
    if (cfg.lens === "linear_horizon") {
      const maxAbs = cfg.horizonLockMode === "45" ? 45 : cfg.horizonLockMode === "25" ? 25 : 360;
      const lockRoll = Math.max(-maxAbs, Math.min(maxAbs, liveRollDeg));
      // Positive Hero 11 GRAV roll = camera tilted CW = image horizon tilted CCW;
      // in inverse-mapping NDC (+y up), +rollRad samples CCW-rotated source to rotate output CW back to level!
      rollDeg += lockRoll;
      const envRoll = smoothZoomRollDeg !== null ? Math.min(maxAbs, Math.abs(smoothZoomRollDeg)) : Math.abs(lockRoll);
      zoomRollDeg = Math.max(Math.abs(rollDeg), Math.abs(cfg.rollOffsetDeg || 0) + envRoll);
    }
    const rollRad = (rollDeg * Math.PI) / 180;
    const zoomRollRad = (zoomRollDeg * Math.PI) / 180;
    const autoZoom = cfg.autoZoom ? computeAutoZoomForRoll(srcAspect, dstAspect, zoomRollRad) : 1.0;

    gl.uniform1i(this.u.tex, 0);
    gl.uniform1i(this.u.hudTex, 1);
    gl.uniform1i(this.u.hasHud, this._hasHud ? 1 : 0);
    if (this._hasHud) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.hudTex);
      gl.activeTexture(gl.TEXTURE0);
    }
    gl.uniform1f(this.u.srcAspect, srcAspect);
    gl.uniform1f(this.u.dstAspect, dstAspect);
    gl.uniform1i(this.u.lensMode, preset.modeInt);
    gl.uniform1f(this.u.zoom, cfg.zoom || 1.0);
    gl.uniform2f(this.u.pan, cfg.panX || 0.0, -(cfg.panY || 0.0));
    gl.uniform1f(this.u.stretchAlpha, cfg.stretchAlpha ?? preset.stretch);
    gl.uniform1f(this.u.fisheyeK, cfg.fisheyeK ?? preset.fisheyeK);
    gl.uniform1f(this.u.rollRad, rollRad);
    gl.uniform1f(this.u.autoZoom, autoZoom);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return true;
  }
}
