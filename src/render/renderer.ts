import type { Vec3 } from "../scene/site.ts";
import { basis, type View } from "./camera.ts";

/**
 * Equirectangular panorama renderer on raw WebGL2.
 *
 * One full-screen triangle; the fragment shader builds the view ray for every pixel and looks
 * the panorama up by longitude/latitude. No cube maps, no meshes, no three.js: a panorama is a
 * single texture upload and the whole renderer is ~150 lines that are easy to reason about.
 *
 * Moving between stations blends two panoramas, re-projected from the moving eye:
 *  - with a depth map, each pixel's ray is marched against that panorama's depth until it
 *    goes behind the recorded surface, and the image is sampled where it hit. Door frames,
 *    columns and walls move with correct parallax.
 *  - without one, the panorama is treated as a sphere of radius `proxyRadius` around its
 *    centre. Cheaper, fine in open spaces, wobbly next to close geometry.
 * Static views skip all of this: one texture lookup per pixel.
 */

const VERT = `#version 300 es
const vec2 P[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
out vec2 vNdc;
void main() {
  vNdc = P[gl_VertexID];
  gl_Position = vec4(P[gl_VertexID], 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 vNdc;
out vec4 outColor;

uniform sampler2D uPanoA;
uniform sampler2D uPanoB;
uniform sampler2D uDepthA;
uniform sampler2D uDepthB;
uniform vec2 uHasDepth;     // per panorama: 1 when a depth map is bound
uniform vec2 uDepthRange;   // near, far of the log encoding
uniform vec3 uForward, uRight, uUp;
uniform vec2 uTan;          // tan(fov/2) * aspect, tan(fov/2)
uniform vec3 uEye;          // current eye position (moves during a transition)
uniform vec3 uCenterA, uCenterB;
uniform float uYawA, uYawB; // per-image yaw offsets
uniform float uBlend;       // 0 = only A, 1 = only B
uniform float uRadius;      // proxy sphere radius for parallax
uniform float uExposure;

const float PI = 3.141592653589793;

vec2 equirectUv(vec3 d, float yawOffset) {
  float lon = atan(-d.y, d.x) - yawOffset;
  float lat = asin(clamp(d.z, -1.0, 1.0));
  return vec2(fract(lon / (2.0 * PI) + 0.5), 0.5 - lat / PI);
}

// direction from a panorama centre to where the eye ray meets that panorama's proxy sphere
vec3 proxyDir(vec3 eye, vec3 dir, vec3 center) {
  vec3 oc = eye - center;
  float b = dot(oc, dir);
  float c = dot(oc, oc) - uRadius * uRadius;
  float h = b * b - c;
  float t = -b + sqrt(max(h, 0.0));
  return normalize(eye + dir * t - center);
}

float depthAt(sampler2D tex, vec3 d, float yawOffset) {
  float v = textureLod(tex, equirectUv(d, yawOffset), 0.0).r;
  return uDepthRange.x * pow(uDepthRange.y / uDepthRange.x, v);
}

// march the eye ray until it passes behind the surface recorded by this panorama
vec3 depthDir(vec3 eye, vec3 dir, vec3 center, sampler2D depth, float yawOffset) {
  float tPrev = 0.0;
  float t = 0.05;
  for (int i = 0; i < 48; i++) {
    vec3 v = eye + dir * t - center;
    float r = length(v);
    if (r > 0.02 && r >= depthAt(depth, v / r, yawOffset)) {
      float lo = tPrev, hi = t;
      for (int j = 0; j < 6; j++) {
        float mid = 0.5 * (lo + hi);
        vec3 m = eye + dir * mid - center;
        float rm = length(m);
        if (rm >= depthAt(depth, m / max(rm, 1e-4), yawOffset)) hi = mid; else lo = mid;
      }
      return normalize(eye + dir * hi - center);
    }
    tPrev = t;
    t *= 1.13;
    if (t > uDepthRange.y) break;
  }
  return dir;
}

vec4 samplePano(sampler2D tex, vec3 d, float yawOffset) {
  vec2 uv = equirectUv(d, yawOffset);
  // Screen-space gradients jump by a whole texture width where longitude wraps, which picks
  // the smallest mip and draws a visible seam. Unwrapping them keeps mip selection honest.
  vec2 dx = dFdx(uv), dy = dFdy(uv);
  dx.x -= round(dx.x);
  dy.x -= round(dy.x);
  return textureGrad(tex, uv, dx, dy);
}

void main() {
  vec3 dir = normalize(uForward + vNdc.x * uTan.x * uRight + vNdc.y * uTan.y * uUp);
  if (uBlend <= 0.0) {
    // standing still: the eye is at the centre, no reprojection needed
    outColor = vec4(samplePano(uPanoA, dir, uYawA).rgb * uExposure, 1.0);
    return;
  }
  vec3 da = uHasDepth.x > 0.5 ? depthDir(uEye, dir, uCenterA, uDepthA, uYawA) : proxyDir(uEye, dir, uCenterA);
  vec4 a = samplePano(uPanoA, da, uYawA);
  vec4 col = a;
  {
    vec3 db = uHasDepth.y > 0.5 ? depthDir(uEye, dir, uCenterB, uDepthB, uYawB) : proxyDir(uEye, dir, uCenterB);
    vec4 b = samplePano(uPanoB, db, uYawB);
    col = mix(a, b, smoothstep(0.0, 1.0, uBlend));
  }
  outColor = vec4(col.rgb * uExposure, 1.0);
}`;

export interface PanoLayer {
  tex: WebGLTexture;
  depth?: WebGLTexture | null;
  center: Vec3;
  yawOffset: number;
}

export interface DrawState {
  view: View;
  eye: Vec3;
  a: PanoLayer;
  b?: PanoLayer;
  blend: number;
}

export class PanoRenderer {
  readonly gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private u: Record<string, WebGLUniformLocation | null> = {};
  proxyRadius = 3.5;
  depthRange: [number, number] = [0.2, 40];
  exposure = 1.0;

  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error("This browser does not support WebGL2.");
    this.gl = gl;
    this.program = link(gl, VERT, FRAG);
    this.vao = gl.createVertexArray()!;
    for (const name of [
      "uPanoA", "uPanoB", "uForward", "uRight", "uUp", "uTan", "uEye", "uCenterA", "uCenterB",
      "uYawA", "uYawB", "uBlend", "uRadius", "uExposure", "uDepthA", "uDepthB", "uHasDepth", "uDepthRange",
    ]) {
      this.u[name] = gl.getUniformLocation(this.program, name);
    }
  }

  /** Upload an image as a mipmapped panorama texture. */
  createTexture(source: TexImageSource): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
    if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
    return tex;
  }

  /** Upload a log-encoded depth map (no mipmaps: depth must not be averaged across edges). */
  createDepthTexture(source: TexImageSource): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  deleteTexture(tex: WebGLTexture) {
    this.gl.deleteTexture(tex);
  }

  /** Match the drawing buffer to the element size (capped at 2x for phones). */
  resize(): { width: number; height: number } {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    return { width: this.canvas.clientWidth, height: this.canvas.clientHeight };
  }

  draw(s: DrawState) {
    const gl = this.gl;
    const { width, height } = this.canvas;
    gl.viewport(0, 0, width, height);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    const b = basis(s.view);
    const t = Math.tan(s.view.fov / 2);
    gl.uniform3fv(this.u.uForward, b.forward);
    gl.uniform3fv(this.u.uRight, b.right);
    gl.uniform3fv(this.u.uUp, b.up);
    gl.uniform2f(this.u.uTan, t * (width / height), t);
    gl.uniform3fv(this.u.uEye, s.eye);
    gl.uniform3fv(this.u.uCenterA, s.a.center);
    gl.uniform1f(this.u.uYawA, s.a.yawOffset);
    gl.uniform1f(this.u.uBlend, s.b ? s.blend : 0);
    gl.uniform1f(this.u.uRadius, this.proxyRadius);
    gl.uniform1f(this.u.uExposure, this.exposure);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, s.a.tex);
    gl.uniform1i(this.u.uPanoA, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, (s.b ?? s.a).tex);
    gl.uniform1i(this.u.uPanoB, 1);
    gl.uniform3fv(this.u.uCenterB, (s.b ?? s.a).center);
    gl.uniform1f(this.u.uYawB, (s.b ?? s.a).yawOffset);
    gl.uniform2f(this.u.uDepthRange, this.depthRange[0], this.depthRange[1]);
    gl.uniform2f(this.u.uHasDepth, s.a.depth ? 1 : 0, s.b?.depth ? 1 : 0);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, s.a.depth ?? s.a.tex);
    gl.uniform1i(this.u.uDepthA, 2);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, s.b?.depth ?? s.a.depth ?? s.a.tex);
    gl.uniform1i(this.u.uDepthB, 3);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error(`Shader compile failed: ${gl.getShaderInfoLog(sh)}`);
  }
  return sh;
}

function link(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram()!;
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`Program link failed: ${gl.getProgramInfoLog(p)}`);
  return p;
}
