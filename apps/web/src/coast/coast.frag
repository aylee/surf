#version 300 es
precision highp float;
in vec3 local;
in vec2 gradient;
in vec3 edges;
in float height;
out vec4 color;
uniform vec4 sea;

uniform float floorMix;

float isoline(float n) {
  float d = abs(fract(n+.5)-.5);
  return 1. - smoothstep(.0,max(.001,fwidth(n)*.82),d);
}

float noise(vec2 p) {
  vec2 i=floor(p), f=fract(p);
  f=f*f*(3.-2.*f);
  vec4 n=dot(i,vec2(41.,113.))+vec4(0.,41.,113.,154.);
  vec4 r=fract(sin(n)*13242.171);
  return mix(mix(r.x,r.y,f.x),mix(r.z,r.w,f.x),f.y);
}

void main() {
  float z = local.z;
  vec2 p = local.xy;
  float depth = max(-z,0.);
  vec3 sand = vec3(.98,.815,.53);
  vec3 green = mix(vec3(.48,.64,.46),vec3(.155,.39,.365),smoothstep(18.,190.,z));
  vec3 land = mix(sand,green,smoothstep(2.,30.,z));
  float steep = length(gradient);
  land = mix(land,vec3(.69,.59,.42),smoothstep(.24,.72,steep)*.7);
  float shade = dot(normalize(vec3(-gradient*3.,1.)),normalize(vec3(-.65,.48,.70)));
  land *= .8 + .38*shade;
  float levels = isoline(z/20.);
  land = mix(land,vec3(.10,.26,.20),levels*.17*smoothstep(.025,.1,steep));
  float coast = 1.-smoothstep(.0,2.,abs(z));
  vec3 water = mix(vec3(.23,.81,.76),vec3(.019,.24,.42),sqrt(smoothstep(.0,26.,depth)));
  water = mix(water,vec3(.02,.145,.3),smoothstep(25.,68.,depth));
  float grain = noise(p*270.);
  land *= .95+.06*grain+.04*noise(p*48.);
  float deep = smoothstep(1.,13.,depth);
  float bands = noise(p*10.+sea.z*.4);
  float phase = dot(p,sea.xy)+sea.z+sin(p.x*7.2+p.y*5.)*.08+(bands-.5)*.26;
  float bright = .5+.5*sin(phase*6.283185);
  float fine = noise(p*74.-sea.z*1.2);
  float streaks = .22+.57*noise(p*16.+2.)+.32*(fine-.5);
  float foam = pow(bright,10.)*streaks;
  float inner = smoothstep(1.,4.,depth)*(1.-deep);
  float wave = (foam*(.45+.55*inner) + bright*.065 + .06*grain + .025*fine)
                * smoothstep(.0,2.,depth);
  wave+=inner*smoothstep(.5,.95,grain*.36+bright*.36+bands*.28)*.59;
  wave *= step(.00001,sea.w) * (1.-smoothstep(.4,1.,fwidth(phase)));
  float bottom = dot(normalize(vec3(-gradient*15.,1.)),normalize(vec3(-.7,.53,.55)));
  vec3 floorColor = water*(.75+.54*bottom);
  float lines = isoline(z/5.);
  floorColor = mix(floorColor,vec3(.80,.99,.94),.53*lines*smoothstep(.002,.018,steep));
  water = mix(water,vec3(.90,1.,.98),wave);
  water = mix(water,floorColor,floorMix);
  vec3 outColor = mix(land,water,smoothstep(.0,.6,edges.x));
  outColor = mix(outColor,vec3(1.,.965,.84),coast*.84);
  if(edges.y>.5) {
    vec3 rock=mix(vec3(.12,.29,.33),vec3(.58,.46,.30),smoothstep(-.11,.01,height));
    rock*=.86+.12*sin(height*135.)+.025*sin(height*311.);
    float floorHeight=min(z*10./2560.,0.);
    if(edges.x>.5 && height>floorHeight)rock=mix(vec3(.013,.17,.29),water*.85,smoothstep(-.14,.01,height));
    float direction=edges.y<1.5?.89:edges.y<2.5?.72:edges.y<3.5?1.:.79;
    outColor=rock*direction;
  }
  color=vec4(outColor,1.);
}
