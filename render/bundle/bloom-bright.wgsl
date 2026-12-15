@group(0) @binding(0) var _sceneColorTex:texture_2d<f32>;
@group(0) @binding(1) var _sceneColorSamp:sampler;
struct UserUniforms {
bloomParams:vec4f,
};
@group(0) @binding(4) var<uniform> u:UserUniforms;
struct PostOutput {
@builtin(position) pos:vec4f,
@location(0) v_uv  :vec2f,
};
const _postPositions=array<vec2f,3>(
vec2f(-1.0,-1.0),
vec2f( 3.0,-1.0),
vec2f(-1.0, 3.0),
);
const _postUVs=array<vec2f,3>(
vec2f(0.0,1.0),
vec2f(2.0,1.0),
vec2f(0.0,-1.0),
);
@vertex fn vertexMain(@builtin(vertex_index) vi:u32)->PostOutput {
var _a:PostOutput;
_a.pos =vec4f(_postPositions[vi],0.0,1.0);
_a.v_uv=_postUVs[vi];
return _a;
}
struct PostInput {
@location(0) v_uv:vec2f,
};
@fragment fn fragmentMain(in:PostInput)->@location(0) vec4f {
let _a=textureSample(_sceneColorTex,_sceneColorSamp,in.v_uv).rgb;
let _b=max((dot(_a,vec3f(0.2126,0.7152,0.0722)) - u.bloomParams.x),0.0);
return vec4f((_a*(_b/(_b+1.0))),1.0);
}