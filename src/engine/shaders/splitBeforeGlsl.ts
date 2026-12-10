/**
 * ARCH-056 / ARCH-057: Pass 2 Split-Screen Before-Side Sampler GLSL Snippet
 *
 * Allows Split Curtain position & Vertical/Horizontal orientation changes to run
 * strictly in Pass 2 (ZERO Pass-1 FBO invalidation or redraw!) while honoring
 * crop, perspective keystone, straighten, flip, and rotation on the Before pane.
 */
export const SPLIT_BEFORE_UNIFORMS_GLSL = `uniform highp sampler2D u_sourceTex;
uniform int u_splitOrientation; // 0 = vertical (x < u_splitX), 1 = horizontal (y < u_splitX)
uniform float u_perspectiveVertical;
uniform float u_perspectiveHorizontal;
uniform float u_straightenRad;
uniform float u_straightenScale;
uniform float u_rotAspect;
uniform int u_rotation;
uniform int u_flipH;
uniform int u_flipV;
uniform vec4 u_tileSrcRect;`;

export const SPLIT_BEFORE_FUNCTIONS_GLSL = `vec2 mapSplitBeforeUv(vec2 outUv) {
  vec2 uv = (u_applyCrop == 1) ? (u_cropRect.xy + outUv * u_cropRect.zw) : outUv;
  if (abs(u_perspectiveVertical) > 0.0001 || abs(u_perspectiveHorizontal) > 0.0001) {
    float kv = (u_perspectiveVertical / 100.0) * 0.45;
    float kh = (u_perspectiveHorizontal / 100.0) * 0.45;
    float s = 1.0 / (1.0 + 0.5 * (abs(kv) + abs(kh)));
    float px = (uv.x - 0.5) * s;
    float py = (uv.y - 0.5) * s;
    float denom = 1.0 + kv * py + kh * px;
    uv = clamp(vec2(px / denom + 0.5, py / denom + 0.5), 0.0, 1.0);
  }
  if (abs(u_straightenRad) > 0.00001) {
    float c = cos(u_straightenRad);
    float s = sin(u_straightenRad);
    vec2 d = vec2((uv.x - 0.5) * u_rotAspect, uv.y - 0.5);
    vec2 r = vec2(d.x * c + d.y * s, -d.x * s + d.y * c) / u_straightenScale;
    uv = vec2(r.x / u_rotAspect + 0.5, r.y + 0.5);
  }
  if (u_flipH == 1) uv.x = 1.0 - uv.x;
  if (u_flipV == 1) uv.y = 1.0 - uv.y;
  vec2 srcUv = uv;
  if (u_rotation == 90) srcUv = vec2(uv.y, 1.0 - uv.x);
  else if (u_rotation == 180) srcUv = vec2(1.0 - uv.x, 1.0 - uv.y);
  else if (u_rotation == 270) srcUv = vec2(1.0 - uv.y, uv.x);
  vec2 clamped = clamp(srcUv, 0.0, 1.0);
  if (u_tileSrcRect.z > 0.0 && u_tileSrcRect.w > 0.0) {
    return clamp((clamped - u_tileSrcRect.xy) / u_tileSrcRect.zw, 0.0, 1.0);
  }
  return clamped;
}`;
