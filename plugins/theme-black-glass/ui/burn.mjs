// A live thermite reaction in WebGL2: no dependencies, no video, no loop point.
//
// - Smoke is a small incompressible fluid solver (buoyancy, swirl, pressure) lit by the fire.
// - Sparks and drops fly in 3D with gravity, drag and floor bounces, drawn with motion blur.
// - Every point of the stream is metal released t seconds ago, in free fall.
//
// Shader clocks wrap on whole noise periods, so it runs for days without a seam. The canvas is only
// resized right before it is redrawn, in the same frame, so a blank canvas is never shown.
// Techniques and constants from other people's work are credited in CREDITS.md.

// Where the pour lands, as a fraction of the viewport width.
const SOURCE_X = 0.62;
const MIN_FRAME_MS = 12;
const SLOWEST_FRAME_S = 1 / 15;

/**
 * Starts the burn on `canvas`. Returns null when the browser has no float-capable WebGL2.
 * @param {HTMLCanvasElement} canvas
 * @param {{ motion: boolean }} opts `motion: false` holds one still frame
 * @returns {{ setMotion(on: boolean): void; stop(): void } | null}
 */
export function startBurn(canvas, opts) {
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false });
  if (!gl) return null;

  /* ---------- shaders ---------- */
  const HEAD = `#version 300 es
  precision highp float; precision highp int; precision highp sampler2D;
  `;
  const QUAD =
    HEAD +
    `out vec2 uv; void main(){ vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2); uv=p; gl_Position=vec4(p*2.-1.,0.,1.); }`;

  // Integer hashes: identical on every GPU and exact forever, unlike fract(sin()).
  const NOISE = `
  uint h2(ivec2 p){ uvec2 q=uvec2(p)*uvec2(2654435761u,3266489917u); uint n=(q.x^q.y)*2654435761u; n^=n>>15; return n*2246822519u; }
  float r2(ivec2 p){ return float(h2(p)>>8)/16777215.; }
  float vn(vec2 p){ ivec2 i=ivec2(floor(p)); vec2 f=fract(p); f=f*f*(3.-2.*f);
    return mix(mix(r2(i),r2(i+ivec2(1,0)),f.x),mix(r2(i+ivec2(0,1)),r2(i+ivec2(1,1)),f.x),f.y); }
  float fbm(vec2 p){ float a=.5,s=0.; mat2 m=mat2(1.6,1.2,-1.2,1.6); for(int i=0;i<5;i++){ s+=a*vn(p); p=m*p; a*=.5; } return s; }
  // y repeats every 64 cells, so a clock wrapped at a multiple of 64 has no seam
  float wn(vec2 p){ ivec2 i=ivec2(floor(p)); vec2 f=fract(p); f=f*f*(3.-2.*f); int a=i.y&63,b=(i.y+1)&63;
    return mix(mix(r2(ivec2(i.x,a)),r2(ivec2(i.x+1,a)),f.x),mix(r2(ivec2(i.x,b)),r2(ivec2(i.x+1,b)),f.x),f.y); }
  // each cell breathes on its own phase: alive, but bounded
  float ln(vec2 p,float ph){ ivec2 i=ivec2(floor(p)); vec2 f=fract(p); f=f*f*(3.-2.*f);
    #define C(o) (.5+.5*sin(ph+6.2831853*r2(i+o)))
    return mix(mix(C(ivec2(0,0)),C(ivec2(1,0)),f.x),mix(C(ivec2(0,1)),C(ivec2(1,1)),f.x),f.y); }`;
  const BB = `
  vec3 bb(float h){ h=clamp(h,0.,1.3);
    return vec3(smoothstep(0.,.35,h), pow(clamp(h*.97-.09,0.,1.2),1.75)*.92, pow(clamp((h-.5)*1.45,0.,1.2),2.1)*.80)*h*h*6.; }`;

  /* --- smoke: a small incompressible fluid solver, y up, velocity in screen heights per second --- */
  const SIM =
    HEAD +
    `in vec2 uv; out vec4 o; uniform vec2 tx; uniform float dt, asp;
  vec4 safe(vec4 v){ return any(isnan(v))||any(isinf(v)) ? vec4(0.) : v; }`;
  const ADVECT =
    SIM +
    `uniform sampler2D vel, q; uniform vec4 fade;
  void main(){ vec2 b=uv-dt*texture(vel,uv).xy/vec2(asp,1.); vec4 v=safe(texture(q,b));
    if(b.x<0.||b.x>1.||b.y>1.) v=vec4(0.);
    o=clamp(v*exp(-fade*dt),-20.,20.); }`;
  const CURL =
    SIM +
    `uniform sampler2D vel;
  void main(){ float l=texture(vel,uv-vec2(tx.x,0)).y,r=texture(vel,uv+vec2(tx.x,0)).y,b=texture(vel,uv-vec2(0,tx.y)).x,t=texture(vel,uv+vec2(0,tx.y)).x;
    o=vec4(.5*((r-l)-(t-b)),0,0,1); }`;
  const FORCE =
    SIM +
    `uniform sampler2D vel, crl, dye; uniform vec2 src, push;
  void main(){ vec2 v=texture(vel,uv).xy;
    float l=abs(texture(crl,uv-vec2(tx.x,0)).x),r=abs(texture(crl,uv+vec2(tx.x,0)).x),b=abs(texture(crl,uv-vec2(0,tx.y)).x),t=abs(texture(crl,uv+vec2(0,tx.y)).x);
    float c=texture(crl,uv).x; vec2 n=vec2(t-b,r-l); n/=length(n)+1e-4; n.y=-n.y;
    v+=n*c*13.*dt;
    vec4 d=texture(dye,uv); v.y+=(d.y*2.3-d.x*.05)*dt;
    vec2 p=(uv-src)*vec2(asp,1.); float g=exp(-dot(p,p)/.0016);
    v+=vec2(push.x,1.7+push.y)*g*dt*5.;
    float s=exp(-p.x*p.x/.0002)*step(src.y,uv.y); v+=vec2(push.y*.5,-.55)*s*dt;
    if(uv.y<src.y-.01) v*=exp(-6.*dt), v.y=max(v.y,0.);
    o=vec4(clamp(v,-4.,4.),0,1); }`;
  const DIVG =
    SIM +
    `uniform sampler2D vel;
  void main(){ o=vec4(.5*(texture(vel,uv+vec2(tx.x,0)).x-texture(vel,uv-vec2(tx.x,0)).x+texture(vel,uv+vec2(0,tx.y)).y-texture(vel,uv-vec2(0,tx.y)).y),0,0,1); }`;
  const PRESS =
    SIM +
    `uniform sampler2D prs, dvg;
  float P(vec2 c){ return texture(prs,c).x*step(0.,c.x)*step(c.x,1.)*step(c.y,1.); }
  void main(){ o=vec4((P(uv-vec2(tx.x,0))+P(uv+vec2(tx.x,0))+P(uv-vec2(0,tx.y))+P(uv+vec2(0,tx.y))-texture(dvg,uv).x)*.25,0,0,1); }`;
  const PROJ =
    SIM +
    `uniform sampler2D vel, prs;
  void main(){ vec2 g=vec2(texture(prs,uv+vec2(tx.x,0)).x-texture(prs,uv-vec2(tx.x,0)).x,texture(prs,uv+vec2(0,tx.y)).x-texture(prs,uv-vec2(0,tx.y)).x);
    o=safe(vec4(texture(vel,uv).xy-g,0,1)); }`;
  const INJECT =
    SIM +
    NOISE +
    `uniform sampler2D dye; uniform vec2 src; uniform float puff, ph;
  void main(){ vec4 d=texture(dye,uv); vec2 p=(uv-src)*vec2(asp,1.), e=1.5/vec2(textureSize(dye,0));
    vec4 near=(texture(dye,uv+vec2(e.x,0))+texture(dye,uv-vec2(e.x,0))+texture(dye,uv+vec2(0,e.y))+texture(dye,uv-vec2(0,e.y)))*.25;
    d=mix(d,near,1.-exp(-18.*dt));
    float n=ln(p*46.,ph)*.65+ln(p*103.+9.,ph*2.)*.5;
    float g=exp(-dot(p,p)/.0013)*n*n*2.2;
    d.x+=dt*g*13.*puff; d.y+=dt*g*15.*puff;
    float s=exp(-p.x*p.x/.00007)*step(src.y,uv.y); d.x+=dt*s*.55*n; d.y+=dt*s*.35;
    o=vec4(min(d.xy,vec2(5.)),0,1); }`;

  // Light through the smoke: march toward the impact, plus glow from every spark via the bloom chain.
  const LIT =
    HEAD +
    `in vec2 uv; out vec4 o; uniform sampler2D dye, glow; uniform vec2 src, px; uniform float asp, flick;
  void main(){ float d=texture(dye,uv).x;
    vec2 to=src+vec2(0.,.015)-uv; float tau=0.;
    for(int i=1;i<=7;i++) tau+=texture(dye,uv+to*(float(i)/8.)).x;
    vec2 a=to*vec2(asp,1.); float r=dot(a,a), path=tau*sqrt(r)/7.;
    float L=.050/(r+.013)*exp(-path*4.6);
    float top=exp(-(texture(dye,uv-vec2(0,.02)).x+texture(dye,uv-vec2(0,.05)).x)*.75);
    vec3 c=mix(vec3(1.,.43,.13),vec3(1.,.21,.035),clamp(path*2.4+r*1.3,0.,1.))*L*top*flick;
    float sx=(uv.x-src.x)*asp; c+=vec3(1.,.34,.08)*.0013/(sx*sx+.0040)*step(src.y,uv.y)*flick*exp(-d*.6);
    vec3 g=(texture(glow,uv+px*vec2(1.5,.5)).rgb+texture(glow,uv+px*vec2(-.5,1.5)).rgb+texture(glow,uv+px*vec2(-1.5,-.5)).rgb+texture(glow,uv+px*vec2(.5,-1.5)).rgb)*.25;
    c+=g*vec3(.42,.24,.13);
    c+=vec3(.0055,.0058,.0075);
    float a1=1.-exp(-d*d*1.5/(d+.55));
    o=vec4(c*a1,1.-a1*.72); }`;

  /* --- the ground and the pour --- */
  const SCENE =
    HEAD +
    NOISE +
    BB +
    `in vec2 uv; out vec4 o;
  uniform vec2 res; uniform float sx, hy, fy, foc, G, v0, scroll, ph, flick; uniform sampler2D glow;
  void main(){
    vec2 p=vec2(uv.x,1.-uv.y)*res; float S=res.y/960.;
    vec3 c=vec3(.0022,.0025,.0034);
    // ground plane in perspective
    if(p.y>hy){
      float pr=max((p.y-hy)/(fy-hy),.004), X=(p.x-sx)/pr/S, Z=foc*(1./pr-1.)/S;
      vec2 w=vec2(X,Z); float R=length(w);
      float lod=smoothstep(.10,.5,pr);
      float rough=fbm(w*.021), fine=vn(w*.23);
      float grit=mix(.5,rough*.72+fine*.38,lod);
      float shade=grit*grit*2.1;
      vec3 ground=vec3(1.,.40,.11)*(5200./(R*R+5200.))*1.05+vec3(1.,.30,.07)*.045*exp(-R/900.);
      c+=ground*shade*flick;
      // damp sheen: what glows above is mirrored below
      vec2 m=vec2(uv.x+(rough-.5)*.012,1.-(2.*fy-p.y)/res.y+(fine-.5)*.02);
      if(p.y>fy-30.*S) c+=texture(glow,m).rgb*.16*smoothstep(.35,.75,grit)*smoothstep(fy-30.*S,fy+20.*S,p.y);
      // molten pool: white-hot in the middle, crusting over toward an irregular shore
      float shore=R/118.+(ln(w*.017,ph)-.5)*.5+(vn(w*.055)-.5)*.55;
      float melt=smoothstep(1.06,.80,shore);
      float skin=ln(w*vec2(.05,.035)+3.,ph)*.6+ln(w*vec2(.13,.09)+20.,ph*2.)*.4;
      float temp=1.13-shore*.34-smoothstep(.40,.72,skin)*smoothstep(.12,.85,shore)*.52;
      c=mix(c,bb(temp)*(.55+.3*flick),melt);
      // cooling veins past the shore
      float vein=1.-abs(2.*fbm(w*.019+7.)-1.); vein=smoothstep(.90,.985,vein);
      c+=bb(.80-R/900.)*vein*smoothstep(2.9,1.05,shore)*(1.-melt)*.5*(.7+.3*ln(w*.02,ph));
    }
    // the pour: a point at height y left the crucible tau seconds ago
    float Y=p.y+40.*S, vy=sqrt(v0*v0+2.*G*Y), tau=(vy-v0)/G;
    if(abs(p.x-sx)<70.*S && p.y<fy+6.*S){
      float thin=sqrt(v0/vy), q=scroll-tau*9.; vec3 pour=vec3(0.);
      for(int k=0;k<4;k++){
        float fk=float(k), side=k==0?0.:(wn(vec2(20.5+fk*7.,q*.5))-.5);
        float drift=(wn(vec2(3.5+fk*11.,q*.25))-.5)*10.*tau+side*(26.+fk*16.)*tau;
        float x=(p.x-sx)/S-drift;
        float n=wn(vec2(40.5+fk*5.,q)), n2=wn(vec2(x*.30+60.*fk,q*2.));
        float r=(k==0?6.2:1.9)*thin*(.50+.95*n);
        float e=x/max(r,.4); float body=exp(-e*e*1.15);
        float gap=k==0 ? mix(1.,smoothstep(.16,.36,n*.65+n2*.35),smoothstep(.15,.75,tau)) : smoothstep(.42,.62,n*.7+n2*.3);
        pour+=bb((k==0?1.17:1.0)-.17*e*e*.6-.13*n2)*body*gap*(k==0?1.35:.85);
      }
      float x=(p.x-sx)/S; pour+=vec3(1.,.36,.08)*exp(-abs(x)/11.)*.22;
      c+=pour*smoothstep(fy+6.*S,fy-4.*S,p.y)*(.80+.2*flick);
    }
    vec2 im=vec2((p.x-sx)/1.9,p.y-fy+4.*S)/S; float ir=dot(im,im);
    float bub=.75+.5*ln(im*.09,ph*3.);
    c+=vec3(1.,.74,.38)*exp(-ir/(300.*bub))*5.5*flick;
    o=vec4(c,1.); }`;

  /* --- sparks: a curved, tapered streak along each particle's real path during the exposure --- */
  const SPARK_V =
    HEAD +
    `
  layout(location=0) in vec4 a; layout(location=1) in vec4 b; layout(location=2) in vec4 c;
  uniform vec2 res; uniform float sx, hy, foc, G; out vec3 q; out vec2 k;
  vec2 at(float s){ vec3 P=a.xyz-b.xyz*s; P.y+=.5*G*c.z*s*s; float r=1./max(1.+P.z/foc,.16); return vec2(sx+P.x*r,hy+P.y*r); }
  void main(){ const float M=5.; float i=float(gl_VertexID>>1), s=float(gl_VertexID&1)*2.-1.;
    float r=1./max(1.+a.z/foc,.16), blur=max(abs(r-1.)-.35,0.)*c.w, u=i/M;
    vec2 p=at(a.w*u), d=at(a.w*max(u-.2,0.))-at(a.w*min(u+.2,1.)); float L=length(d); d=L>.05?d/L:vec2(0.,-1.);
    float body=b.w*r, w=max(body*(1.-.6*u),.55)+blur, cap=0.;
    if(i==0.){ p+=d*w*1.7; cap=1.7; } if(i==M){ p-=d*w*1.7; cap=1.7; }
    p+=vec2(-d.y,d.x)*s*w*1.7; q=vec3(u,s*1.7,cap);
    float thin=min(1.,body/.55); k=vec2(c.x,c.y*thin*body/(body+blur*1.4));
    gl_Position=vec4(p.x/res.x*2.-1.,1.-p.y/res.y*2.,0.,1.); }`;
  const SPARK_F =
    HEAD +
    BB +
    `in vec3 q; in vec2 k; out vec4 o;
  void main(){ float u=clamp(q.x,0.,1.); float a=exp(-(q.y*q.y+q.z*q.z)*1.5)*(1.-u)*(1.-.35*u);
    o=vec4(bb(k.x*(1.-.20*u))*a*k.y,1.); }`;

  /* --- bloom and tone map --- */
  const DOWN =
    HEAD +
    `in vec2 uv; out vec4 o; uniform sampler2D a; uniform vec2 px;
  vec3 s(vec2 p){ vec3 v=texture(a,p).rgb; return any(isnan(v))||any(isinf(v)) ? vec3(0.) : min(v,vec3(30.)); }
  void main(){ o=vec4((s(uv)*4.+s(uv+px)+s(uv+px*vec2(-1,1))+s(uv+px*vec2(1,-1))+s(uv-px))/8.,1.); }`;
  const UP =
    HEAD +
    `in vec2 uv; out vec4 o; uniform sampler2D a; uniform vec2 px; uniform float g;
  void main(){ vec3 c=texture(a,uv+px*vec2(-2,0)).rgb+texture(a,uv+px*vec2(2,0)).rgb+texture(a,uv+px*vec2(0,2)).rgb+texture(a,uv+px*vec2(0,-2)).rgb;
    c+=2.*(texture(a,uv+px*vec2(-1,1)).rgb+texture(a,uv+px).rgb+texture(a,uv+px*vec2(1,-1)).rgb+texture(a,uv-px).rgb);
    o=vec4(c/12.*g,1.); }`;
  const FINAL =
    HEAD +
    NOISE +
    `in vec2 uv; out vec4 o; uniform sampler2D a, b, lit; uniform vec2 res; uniform float sx, scroll, seed;
  vec3 aces(vec3 x){ return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.); }
  void main(){
    vec2 p=vec2(uv.x,1.-uv.y)*res; float near=exp(-abs(p.x-sx)/110.)*uv.y;
    vec2 hz=vec2(wn(vec2(p.x*.05,p.y*.03+scroll*.5))-.5,wn(vec2(p.x*.05+9.,p.y*.03+scroll*.5))-.5)*near*4./res;
    vec4 s=texture(lit,uv+hz);
    vec3 c=texture(a,uv+hz).rgb*s.a+s.rgb+texture(b,uv).rgb*.085;
    vec2 v=uv-.5; c*=1.-dot(v,v)*.5;
    c=pow(aces(max(c,0.)*.95),vec3(1./2.2));
    c+=(r2(ivec2(gl_FragCoord.xy)+ivec2(int(seed),int(seed)*7))-.5)/170.;
    o=vec4(c,1.); }`;

  let P, vao, buf, empty, RT;
  function prog(vs, fs) {
    const p = gl.createProgram();
    for (const [type, src] of [
      [gl.VERTEX_SHADER, vs],
      [gl.FRAGMENT_SHADER, fs],
    ]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost())
        throw new Error(`burn shader: ${gl.getShaderInfoLog(s)}`);
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost())
      throw new Error(`burn link: ${gl.getProgramInfoLog(p)}`);
    const u = {},
      n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
    for (let i = 0; i < n; i++) {
      const a = gl.getActiveUniform(p, i);
      u[a.name] = gl.getUniformLocation(p, a.name);
    }
    return { p, u };
  }
  function target(w, h) {
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
      gl.texParameteri(gl.TEXTURE_2D, k, gl.LINEAR);
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
      gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { tex, fb, w, h };
  }
  const drop = (r) => {
    gl.deleteTexture(r.tex);
    gl.deleteFramebuffer(r.fb);
  };

  /* ---------- sizes. World units are CSS px at the depth of the stream. ---------- */
  let W = 1,
    H = 1,
    S = 1,
    horizon = 0,
    floorY = 0,
    foc = 1,
    G = 1,
    V0 = 1,
    scale = 1,
    dirty = true;
  function measure() {
    W = Math.max(1, innerWidth);
    H = Math.max(1, innerHeight);
    S = H / 960;
    horizon = H * 0.845;
    floorY = H * 0.935;
    foc = H * 0.95;
    G = H * 1.05;
    V0 = H * 0.38;
  }
  function allocate() {
    dirty = false;
    measure();
    const r = Math.min(devicePixelRatio || 1, 1.5) * scale,
      w = Math.max(2, Math.round(W * r)),
      h = Math.max(2, Math.round(H * r));
    canvas.width = w;
    canvas.height = h;
    if (RT) {
      drop(RT.scene);
      RT.mips.forEach(drop);
      drop(RT.lit);
    } else RT = {};
    RT.scene = target(w, h);
    RT.mips = [];
    for (let i = 1; i <= 6; i++) RT.mips.push(target(Math.max(2, w >> i), Math.max(2, h >> i)));
    const lh = Math.min(360, h);
    RT.lit = target(Math.max(2, Math.round((lh * W) / H)), lh);
    // The smoke keeps its own grid, so changing resolution never resets it.
    if (!RT.vel) {
      const sh = 144,
        sw = Math.round(sh * Math.min(2.4, Math.max(0.6, W / H))),
        dh = 400,
        dw = Math.round((dh * sw) / sh);
      RT.vel = [target(sw, sh), target(sw, sh)];
      RT.prs = [target(sw, sh), target(sw, sh)];
      RT.dvg = target(sw, sh);
      RT.crl = target(sw, sh);
      RT.dye = [target(dw, dh), target(dw, dh)];
    }
  }
  function build() {
    if (
      !(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"))
    )
      return false;
    RT = null;
    P = {
      adv: prog(QUAD, ADVECT),
      curl: prog(QUAD, CURL),
      force: prog(QUAD, FORCE),
      div: prog(QUAD, DIVG),
      press: prog(QUAD, PRESS),
      proj: prog(QUAD, PROJ),
      inj: prog(QUAD, INJECT),
      lit: prog(QUAD, LIT),
      scene: prog(QUAD, SCENE),
      spark: prog(SPARK_V, SPARK_F),
      down: prog(QUAD, DOWN),
      up: prog(QUAD, UP),
      fin: prog(QUAD, FINAL),
    };
    vao = gl.createVertexArray();
    buf = gl.createBuffer();
    empty = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);
    for (let a = 0; a < 3; a++) {
      gl.enableVertexAttribArray(a);
      gl.vertexAttribPointer(a, 4, gl.FLOAT, false, F * 4, a * 16);
      gl.vertexAttribDivisor(a, 1);
    }
    allocate();
    return true;
  }

  /* ---------- particles: x right, y down from the horizon, z away from the camera ---------- */
  const N = 8000,
    F = 12,
    data = new Float32Array(N * F);
  const arr = () => new Float32Array(N);
  const x = arr(),
    y = arr(),
    z = arr(),
    vx = arr(),
    vy = arr(),
    vz = arr(),
    age = arr(),
    life = arr(),
    size = arr(),
    heat = arr(),
    drag = arr(),
    since = arr(),
    rnd = arr(),
    kind = new Uint8Array(N);
  const FINE = 0,
    DROP = 1,
    GLOB = 2,
    EMBER = 3,
    STREAM = 4;
  const R = (a, b) => a + Math.random() * (b - a),
    gauss = () => (Math.random() + Math.random() + Math.random() + Math.random() - 2) * 0.87;
  let cursor = 0,
    T = 0,
    sourceX = null,
    flick = 1,
    surge = 1,
    puff = 1,
    pushX = 0,
    pushY = 0,
    carry = [0, 0, 0, 0],
    nextGlob = 0.3;
  let motion = opts.motion;

  function spawn(k, px, py, pz, ux, uy, uz, l, s, h, d) {
    let i = cursor,
      tries = 0;
    do {
      i = (i + 1) % N;
    } while (age[i] < life[i] && ++tries < 60);
    if (tries >= 60) return;
    cursor = i;
    x[i] = px;
    y[i] = py;
    z[i] = pz;
    vx[i] = ux;
    vy[i] = uy;
    vz[i] = uz;
    age[i] = 0;
    since[i] = 0;
    life[i] = l;
    size[i] = s;
    heat[i] = h;
    drag[i] = d;
    kind[i] = k;
    rnd[i] = Math.random();
  }
  // A cone of ejecta. Small sparks leave fastest and lose speed fastest.
  function spray(n, px, py, pz, power, spread) {
    for (let i = 0; i < n; i++) {
      const big = Math.random() < 0.13,
        a = R(0, Math.PI * 2),
        lean = Math.min(1.5, Math.abs(gauss()) * spread + 0.04);
      const v = H * power * (big ? R(0.35, 1.25) : 0.35 + 1.75 * Math.random() ** 1.7);
      const s = Math.sin(lean),
        up = Math.cos(lean);
      if (big)
        spawn(
          DROP,
          px,
          py,
          pz,
          Math.cos(a) * s * v,
          -up * v,
          Math.sin(a) * s * v,
          R(0.9, 2.3),
          S * (0.85 + 1.25 * Math.random() ** 3),
          R(0.95, 1.16),
          0.35,
        );
      else
        spawn(
          FINE,
          px,
          py,
          pz,
          Math.cos(a) * s * v,
          -up * v,
          Math.sin(a) * s * v,
          R(0.2, 0.6) + 1.1 * Math.random() ** 2.5,
          S * R(0.34, 0.9),
          R(0.88, 1.14),
          R(0.9, 2.6),
        );
    }
  }
  const take = (slot, amount) => {
    carry[slot] += amount;
    const n = carry[slot] | 0;
    carry[slot] -= n;
    return n;
  };

  function step(dt) {
    T += dt;
    const FY = floorY - horizon,
      ease = (r) => 1 - Math.exp(-r * dt);
    // Light and output wander smoothly. Nothing here jumps.
    flick += (1 + 0.1 * Math.sin(T * 11.3) * Math.sin(T * 7.1) + R(-0.16, 0.16) - flick) * ease(16);
    surge +=
      (1 + 0.45 * Math.sin(T * 0.83) * Math.sin(T * 0.37 + 1) + 0.35 * Math.sin(T * 2.9) - surge) *
      ease(5);
    puff += (R(0.35, 1.65) - puff) * ease(5);
    pushX += (R(-3.4, 3.4) - pushX) * ease(4);
    pushY += (R(-1.2, 1.2) - pushY) * ease(5);

    spray(take(0, dt * 3100 * surge), R(-7, 7) * S, FY - 3 * S, R(-6, 6) * S, 1.02, 0.92);
    for (let n = take(1, dt * 210); n--; )
      spawn(
        STREAM,
        R(-2.4, 2.4) * S,
        -horizon - 40 * S,
        R(-3, 3) * S,
        gauss() * 15 * S,
        V0 * R(0.96, 1.06),
        gauss() * 15 * S,
        3,
        S * R(0.9, 2.5),
        R(1.0, 1.18),
        0,
      );
    for (let n = take(2, dt * 260); n--; ) {
      // sparks thrown off the falling stream
      const d = Math.random() ** 0.7 * (floorY + 20),
        v = Math.sqrt(V0 * V0 + 2 * G * d);
      spawn(
        FINE,
        R(-4, 4) * S,
        d - horizon - 20,
        0,
        gauss() * H * 0.16,
        v * R(0.45, 0.85),
        gauss() * H * 0.16,
        R(0.15, 0.7),
        S * R(0.32, 0.75),
        R(0.85, 1.1),
        R(0.8, 2.2),
      );
    }
    for (let n = take(3, dt * 16); n--; )
      spawn(
        EMBER,
        R(-0.62, 0.62) * W,
        -horizon - 10,
        R(-0.45, 0.9) * foc,
        0,
        H * R(0.03, 0.09),
        0,
        R(8, 15),
        S * R(0.6, 1.3),
        R(0.55, 0.78),
        0,
      );
    if (T > nextGlob) {
      // burning clumps falling through the scene
      spawn(
        GLOB,
        R(-0.75, 0.75) * W,
        -horizon - 40,
        R(-0.12, 0.8) * foc,
        gauss() * 40 * S,
        H * R(0.1, 0.4),
        0,
        6,
        S * R(2.1, 3.6),
        1.18,
        0.05,
      );
      nextGlob = T + R(0.22, 0.85);
    }

    for (let i = 0; i < N; i++) {
      if (age[i] >= life[i]) continue;
      age[i] += dt;
      since[i] += dt;
      const k = kind[i];
      if (k === EMBER) {
        // drifts down, but the plume can carry it up again
        const lift = Math.exp(-Math.abs(x[i]) / (0.13 * H)) * 0.42 * H;
        vx[i] += (Math.sin(T * (0.7 + rnd[i]) + rnd[i] * 40) * 26 * S - vx[i]) * ease(1.5);
        vy[i] += ((0.035 + 0.05 * rnd[i]) * H - lift - vy[i]) * ease(1.2);
      } else {
        const f = Math.exp(-drag[i] * dt);
        vx[i] *= f;
        vz[i] *= f;
        vy[i] = vy[i] * f + G * dt;
        if (k === FINE) {
          const j = 260 * S * dt;
          vx[i] += R(-j, j);
          vy[i] += R(-j, j);
        }
      }
      x[i] += vx[i] * dt;
      y[i] += vy[i] * dt;
      z[i] += vz[i] * dt;
      if (z[i] < -foc * 0.8) {
        age[i] = life[i];
        continue;
      }
      if (vy[i] > 0 && k !== EMBER) {
        if (y[i] > FY) {
          y[i] = FY - 0.1;
          if (k === GLOB) {
            spray(46, x[i], FY - 2, z[i], 0.4, 1.0);
            age[i] = life[i];
          } else if (k === STREAM) age[i] = life[i];
          else {
            vy[i] *= -R(0.18, 0.5);
            vx[i] *= 0.62;
            vz[i] *= 0.62;
            since[i] = 0;
            age[i] += life[i] * 0.1;
          }
        }
      }
      if (k === GLOB && Math.random() < dt * 120)
        spawn(
          FINE,
          x[i] + gauss() * size[i],
          y[i],
          z[i],
          vx[i] * 0.4 + gauss() * 90 * S,
          vy[i] * 0.5 + gauss() * 70 * S,
          gauss() * 60 * S,
          R(0.2, 0.9),
          S * R(0.32, 0.8),
          R(0.8, 1.05),
          1.6,
        );
      // Carbon in the iron: a few drops pop into a tiny star.
      if (k === DROP && age[i] >= life[i] && rnd[i] < 0.22)
        for (let c = 4 + ((rnd[i] * 20) | 0); c--; )
          spawn(
            FINE,
            x[i],
            y[i],
            z[i],
            gauss() * 300 * S,
            gauss() * 300 * S,
            gauss() * 300 * S,
            R(0.07, 0.2),
            S * R(0.3, 0.55),
            1.08,
            6,
          );
    }
  }
  function pack() {
    let n = 0;
    for (let i = 0; i < N; i++) {
      if (age[i] >= life[i]) continue;
      const u = age[i] / life[i],
        k = kind[i],
        o = n * F;
      data[o] = x[i];
      data[o + 1] = y[i];
      data[o + 2] = z[i];
      data[o + 3] = Math.min(
        since[i],
        k === FINE ? 0.048 : k === EMBER ? 0.03 : k === STREAM ? 0.022 : 0.04,
      );
      data[o + 4] = vx[i];
      data[o + 5] = vy[i];
      data[o + 6] = vz[i];
      data[o + 7] = size[i];
      data[o + 8] =
        heat[i] *
        (k === GLOB || k === STREAM
          ? 1
          : k === EMBER
            ? 0.9 + 0.18 * Math.sin(T * (3 + 5 * rnd[i]) + rnd[i] * 50)
            : 1 - 0.5 * u * u - 0.1 * u);
      data[o + 9] =
        (k === EMBER ? Math.min(1, age[i]) : 1) *
        Math.min(1, (1 - u) * 4) *
        (k === FINE ? 1.15 : 1);
      data[o + 10] = k === EMBER ? 0 : 1;
      data[o + 11] = 3.4 * S;
      n++;
    }
    return n;
  }

  /* ---------- drawing ---------- */
  const wrap = (v, m) => v - Math.floor(v / m) * m;
  const tex = (unit, loc, rt) => {
    if (!loc) return;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, rt.tex);
    gl.uniform1i(loc, unit);
  };
  function use(p, rt) {
    const u = p.u;
    gl.useProgram(p.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, rt ? rt.fb : null);
    gl.viewport(0, 0, rt ? rt.w : canvas.width, rt ? rt.h : canvas.height);
    const f = (n, v) => u[n] && gl.uniform1f(u[n], v);
    if (u.res) gl.uniform2f(u.res, W, H);
    if (u.src) gl.uniform2f(u.src, sourceX / W, 1 - floorY / H);
    f("sx", sourceX);
    f("hy", horizon);
    f("fy", floorY);
    f("foc", foc);
    f("G", G);
    f("v0", V0);
    f("asp", W / H);
    f("scroll", wrap(T * 9, 256));
    f("ph", wrap(T * 0.9, Math.PI * 2));
    f("flick", flick);
    return u;
  }
  const quad = () => {
    gl.bindVertexArray(empty);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  function smoke(dt) {
    gl.disable(gl.BLEND);
    const pass = (p, rt, texs, more) => {
      const u = use(p, rt);
      gl.uniform1f(u.dt, dt);
      if (u.tx) gl.uniform2f(u.tx, 1 / RT.vel[0].w, 1 / RT.vel[0].h);
      for (const [i, [n, t]] of texs.entries()) tex(i, u[n], t);
      if (more) more(u);
      quad();
    };
    const { vel, prs, dye } = RT;
    pass(
      P.adv,
      vel[1],
      [
        ["vel", vel[0]],
        ["q", vel[0]],
      ],
      (u) => gl.uniform4f(u.fade, 0.22, 0.22, 0, 0),
    );
    vel.reverse();
    pass(P.curl, RT.crl, [["vel", vel[0]]]);
    pass(
      P.force,
      vel[1],
      [
        ["vel", vel[0]],
        ["crl", RT.crl],
        ["dye", dye[0]],
      ],
      (u) => gl.uniform2f(u.push, pushX, pushY),
    );
    vel.reverse();
    pass(P.div, RT.dvg, [["vel", vel[0]]]);
    for (let i = 0; i < rounds; i++) {
      pass(P.press, prs[1], [
        ["prs", prs[0]],
        ["dvg", RT.dvg],
      ]);
      prs.reverse();
    }
    pass(P.proj, vel[1], [
      ["vel", vel[0]],
      ["prs", prs[0]],
    ]);
    vel.reverse();
    pass(
      P.adv,
      dye[1],
      [
        ["vel", vel[0]],
        ["q", dye[0]],
      ],
      (u) => gl.uniform4f(u.fade, 0.21, 0.95, 0, 0),
    );
    dye.reverse();
    pass(P.inj, dye[1], [["dye", dye[0]]], (u) => {
      gl.uniform1f(u.puff, puff);
      gl.uniform1f(u.ph, wrap(T * 0.9, Math.PI * 2));
    });
    dye.reverse();
  }
  function draw() {
    const { scene, mips, lit } = RT;
    gl.disable(gl.BLEND);
    let u = use(P.scene, scene);
    tex(0, u.glow, mips[2]);
    quad();
    const n = pack();
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    use(P.spark, scene);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, n * F);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 12, n);
    gl.disable(gl.BLEND);
    let src = scene;
    for (const m of mips) {
      u = use(P.down, m);
      tex(0, u.a, src);
      gl.uniform2f(u.px, 1 / src.w, 1 / src.h);
      quad();
      src = m;
    }
    gl.enable(gl.BLEND);
    for (let i = mips.length - 1; i > 0; i--) {
      u = use(P.up, mips[i - 1]);
      tex(0, u.a, mips[i]);
      gl.uniform2f(u.px, 0.5 / mips[i].w, 0.5 / mips[i].h);
      gl.uniform1f(u.g, 0.78);
      quad();
    }
    gl.disable(gl.BLEND);
    u = use(P.lit, lit);
    tex(0, u.dye, RT.dye[0]);
    tex(1, u.glow, mips[3]);
    gl.uniform2f(u.px, 1.6 / mips[3].w, 1.6 / mips[3].h);
    quad();
    u = use(P.fin, null);
    tex(0, u.a, scene);
    tex(1, u.b, mips[0]);
    tex(2, u.lit, lit);
    gl.uniform1f(u.seed, (Math.random() * 4096) | 0);
    quad();
  }

  /* ---------- the frame loop ---------- */
  const aim = () => innerWidth * SOURCE_X;
  let last = 0,
    raf = 0,
    frames = 0,
    spent = 0,
    lost = false,
    rounds = 16,
    sparse = 1,
    tick = 0,
    owed = 0,
    held = false;
  function advance(dt) {
    const parts = Math.max(1, Math.ceil(dt / (1 / 45)));
    for (let i = 0; i < parts; i++) step(dt / parts);
    owed += dt;
    if (++tick % sparse === 0) {
      smoke(Math.min(owed, 1 / 20));
      owed = 0;
    }
  }
  function frame(now) {
    raf = 0;
    if (lost) return;
    // Fast displays get every second frame: past about 80 a second it only costs power.
    if (now - last < MIN_FRAME_MS) {
      raf = requestAnimationFrame(frame);
      return;
    }
    const real = (now - last) / 1000;
    last = now;
    const dt = Math.min(1 / 20, Math.max(1 / 240, real || 1 / 60)); // a stall slows the fire, it never skips
    if (dirty) allocate(); // resize and redraw in the same frame
    sourceX += (aim() - sourceX) * (1 - Math.exp(-7 * dt));
    advance(dt);
    draw();
    frames++;
    spent += Math.min(real, 2);
    if (frames >= 40 || (frames >= 6 && spent > 1.5)) {
      tune(spent / frames);
      frames = spent = 0;
    }
    if (motion && !held) raf = requestAnimationFrame(frame);
  }
  // A page that cannot keep up gives up detail first: pixels, then smoke, then motion. Thermite
  // staying responsive matters more than the backdrop, so the last step holds a still frame until
  // the tab is next shown.
  function tune(avg) {
    if (avg <= 0.022) return;
    if (scale > 0.42) {
      scale = Math.max(0.42, scale * Math.max(0.6, Math.sqrt(0.0167 / avg)));
      dirty = true;
    } else if (sparse === 1) {
      rounds = 8;
      sparse = 2;
    } else if (avg > SLOWEST_FRAME_S) held = true;
  }
  const play = () => {
    if (!raf && !lost && motion && !held) {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    }
  };
  const still = () => {
    if (lost) return;
    if (dirty) allocate();
    sourceX = aim();
    draw();
    draw();
  };
  // Open mid-burn: run the first five seconds with coarse smoke, then draw.
  function warm() {
    const fine = [rounds, sparse];
    [rounds, sparse] = [6, 3];
    sourceX = aim();
    for (let i = 0; i < 110; i++) advance(1 / 22);
    [rounds, sparse] = fine;
    draw();
  }

  const onResize = () => {
    dirty = true;
    if (!motion || held) still();
  };
  const onShown = () => {
    if (document.hidden) return;
    held = false;
    frames = spent = 0;
    play();
  };
  const onLost = (e) => {
    e.preventDefault();
    lost = true;
    cancelAnimationFrame(raf);
    raf = 0;
    canvas.style.visibility = "hidden";
  };
  const onRestored = () => {
    lost = false;
    if (!build()) return;
    warm();
    canvas.style.visibility = "";
    play();
  };

  if (!build()) return null;
  warm();
  addEventListener("resize", onResize);
  document.addEventListener("visibilitychange", onShown);
  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", onRestored);
  play();

  return {
    setMotion(on) {
      if (on === motion) return;
      motion = on;
      if (on) play();
      else {
        cancelAnimationFrame(raf);
        raf = 0;
        still();
      }
    },
    stop() {
      motion = false;
      cancelAnimationFrame(raf);
      raf = 0;
      removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onShown);
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestored);
      gl.getExtension("WEBGL_lose_context")?.loseContext(); // hand the GPU memory back now
    },
  };
}
