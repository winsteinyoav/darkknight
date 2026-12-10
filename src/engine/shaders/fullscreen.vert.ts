export const PASS1_VERTEX_SHADER_SOURCE = `#version 300 es
precision highp float;
precision highp int;

const vec2 POSITIONS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);

const vec2 TEXCOORDS[4] = vec2[4](
  vec2(0.0, 1.0),
  vec2(1.0, 1.0),
  vec2(0.0, 0.0),
  vec2(1.0, 0.0)
);

out vec2 v_texCoord;

void main() {
  gl_Position = vec4(POSITIONS[gl_VertexID], 0.0, 1.0);
  v_texCoord = TEXCOORDS[gl_VertexID];
}
`;

export const PASS2_VERTEX_SHADER_SOURCE = `#version 300 es
precision highp float;
precision highp int;

const vec2 POSITIONS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);

// FBO texture coordinates (y=0 bottom, y=1 top)
const vec2 FBO_UVS[4] = vec2[4](
  vec2(0.0, 0.0),
  vec2(1.0, 0.0),
  vec2(0.0, 1.0),
  vec2(1.0, 1.0)
);

// Output image coordinates (y=0 top, y=1 bottom) for Vignette, Grain & Split
const vec2 OUT_UVS[4] = vec2[4](
  vec2(0.0, 1.0),
  vec2(1.0, 1.0),
  vec2(0.0, 0.0),
  vec2(1.0, 0.0)
);

out vec2 v_fboUv;
out vec2 v_outUv;

void main() {
  gl_Position = vec4(POSITIONS[gl_VertexID], 0.0, 1.0);
  v_fboUv = FBO_UVS[gl_VertexID];
  v_outUv = OUT_UVS[gl_VertexID];
}
`;
