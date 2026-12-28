#version 300 es
precision highp float;
layout(location=0) in vec3 point;
layout(location=1) in vec2 slope;
layout(location=2) in vec3 flags;
uniform vec4 camera;
uniform vec4 scale;
uniform vec4 sea;
uniform float floorMix;
out vec3 local;
out vec2 gradient;
out vec3 edges;
out float height;

void main() {
  vec2 forward = camera.xy;
  float depth = dot(point.xy,forward);
  float lateral = dot(point.xy,vec2(-forward.y,forward.x));
  float ocean = flags.x;
  float z = point.z * scale.z;
  if(ocean>0.5) {
    float phase = (dot(point.xy,sea.xy)+sea.z)*6.283185;
    float wave = sin(phase)*sea.w*smoothstep(0.,5.,-point.z);
    z = mix(wave, point.z*scale.w, floorMix);
  }
  z = mix(z,-.252,flags.z);
  float top = -depth*camera.z + z*camera.w;
  gl_Position = vec4(lateral*scale.x, (top+.025)*scale.y, -(depth*camera.w+z*camera.z)*.33, 1.);
  local=point;
  height=z;
  gradient=slope;
  edges=flags;
}
