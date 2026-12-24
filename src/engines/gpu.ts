import { BaseEngine } from './base';
import type { Capability, EngineConfig } from '../types';

const vertex = `#version 300 es
in vec2 position;
void main() { gl_Position = vec4(position, 0., 1.); }`;
const fragment = `#version 300 es
precision highp float;
uniform float time;
uniform float size;
uniform int complexity;
out vec4 color;
void main() {
  vec2 p = gl_FragCoord.xy / size;
  vec3 v = vec3(p, time * .01);
  for (int i = 0; i < 128; i++) {
    if (i >= complexity) break;
    v = sin(v.yzx * 1.73 + vec3(p, float(i) * .07)) + cos(v.zxy * 1.21 + time * .03);
  }
  // Keep the expensive result observable in a small shading contribution.
  // A stable teal sphere replaces chaotic colour distortion. Every RGB channel
  // stays below .32, even as time/settings change (SDR luminance < .084).
  vec2 q = p * 2. - 1.;
  float dome = sqrt(max(0., 1. - dot(q, q)));
  float work = clamp(dot(v, vec3(.1666667)) + .5, 0., 1.);
  float shade = clamp(.20 + .1195 * dome + .0005 * work, .20, .32);
  color = vec4(shade * vec3(.65, .85, 1.), 1.);
}`;
const GRAPHICS_NAME_LIMIT = 200;
/** The browser's own name for the graphics in use: untrusted text, possibly hidden or shortened. */
export function graphicsName(gl: WebGL2RenderingContext): string {
  try {
    let name: unknown = gl.getParameter(gl.RENDERER);
    // Firefox answers here and warns about the extension, so ask it only for this placeholder.
    if (name === 'WebKit WebGL') {
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      if (info) name = gl.getParameter(info.UNMASKED_RENDERER_WEBGL) || name;
    }
    if (typeof name !== 'string') return '';
    const clean = name.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
    return clean.length > GRAPHICS_NAME_LIMIT ? `${clean.slice(0, GRAPHICS_NAME_LIMIT)}…` : clean;
  } catch {
    return '';
  }
}
function shader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const result = gl.createShader(type);
  if (!result) throw new Error('Could not allocate a shader.');
  gl.shaderSource(result, source);
  gl.compileShader(result);
  if (!gl.getShaderParameter(result, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(result);
    gl.deleteShader(result);
    throw new Error(`Shader compilation failed: ${message}`);
  }
  return result;
}
interface Resources {
  program: WebGLProgram;
  buffer: WebGLBuffer;
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
}
function resources(gl: WebGL2RenderingContext, size: number): Resources {
  const vs = shader(gl, gl.VERTEX_SHADER, vertex);
  let fs: WebGLShader | undefined;
  const program = gl.createProgram(),
    buffer = gl.createBuffer(),
    texture = gl.createTexture(),
    framebuffer = gl.createFramebuffer();
  try {
    if (!program || !buffer || !texture || !framebuffer) throw new Error('GPU resource allocation failed.');
    fs = shader(gl, gl.FRAGMENT_SHADER, fragment);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw new Error(`Shader link failed: ${gl.getProgramInfoLog(program)}`);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.useProgram(program);
    const location = gl.getAttribLocation(program, 'position');
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw new Error('GPU framebuffer incomplete.');
    gl.viewport(0, 0, size, size);
    // Tile-based GPUs, including Apple Silicon, discard fragments covered by a later
    // opaque draw, so repeated opaque passes cost one pass. Averaging each pass with
    // the previous result makes every fragment necessary. Colours stay within the
    // assessed shader bound because each output is a mix of bounded values.
    gl.enable(gl.BLEND);
    gl.blendColor(0, 0, 0, 0.5);
    gl.blendFuncSeparate(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA, gl.ONE, gl.ZERO);
    gl.uniform1f(gl.getUniformLocation(program, 'size'), size);
    return { program, buffer, texture, framebuffer };
  } catch (error) {
    gl.deleteProgram(program);
    gl.deleteBuffer(buffer);
    gl.deleteTexture(texture);
    gl.deleteFramebuffer(framebuffer);
    throw error;
  } finally {
    gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
  }
}
function release(gl: WebGL2RenderingContext, r: Resources): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.useProgram(null);
  gl.deleteProgram(r.program);
  gl.deleteBuffer(r.buffer);
  gl.deleteTexture(r.texture);
  gl.deleteFramebuffer(r.framebuffer);
}
export class GpuEngine extends BaseEngine {
  readonly id = 'gpu';
  graphics?: string;
  private gl: WebGL2RenderingContext | null = null;
  private r?: Resources;
  private config?: EngineConfig;
  private frame = 0;
  private frames = 0;
  private draws = 0;
  private confirmations = 0;
  private lastReport = 0;
  private fence: WebGLSync | null = null;
  constructor(private canvas: HTMLCanvasElement) {
    super();
    canvas.addEventListener('webglcontextlost', event => {
      event.preventDefault();
      // The browser has already discarded these. Deleting them once the context is
      // restored raises a WebGL error, which would end the resumed run as a failure.
      this.fence = null;
      this.r = undefined;
      if (this.sessionId) {
        this.pause();
        this.error('GPU context lost. Restoration does not establish a hardware fault; explicit resume is required.');
      }
    });
  }
  async probe(): Promise<Capability> {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 4;
    let gl: WebGL2RenderingContext | null = null,
      r: Resources | undefined;
    try {
      gl = canvas.getContext('webgl2', {
        antialias: false,
        powerPreference: 'high-performance',
        failIfMajorPerformanceCaveat: true,
      });
      if (!gl) throw new Error('WebGL2 hardware context unavailable.');
      r = resources(gl, 4);
      gl.uniform1i(gl.getUniformLocation(r.program, 'complexity'), 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const pixel = new Uint8Array(4);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      if (pixel[3] !== 255 || gl.getError() !== gl.NO_ERROR) throw new Error('WebGL2 draw/readback validation failed.');
      return {
        available: true,
        reason: 'WebGL2 shader, framebuffer and draw/readback verified. GPU selection is advisory.',
        graphics: graphicsName(gl),
      };
    } catch (error) {
      return { available: false, reason: String(error) };
    } finally {
      if (gl && r) release(gl, r);
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }
  async start(sessionId: string, config: EngineConfig): Promise<void> {
    this.dispose();
    this.sessionId = sessionId;
    this.config = config;
    this.graphics = undefined;
    this.canvas.width = this.canvas.height = config.resolution;
    this.gl = this.canvas.getContext('webgl2', {
      antialias: false,
      powerPreference: 'high-performance',
      failIfMajorPerformanceCaveat: true,
    });
    if (!this.gl || this.gl.isContextLost()) throw new Error('WebGL2 context unavailable or awaiting restoration.');
    if (config.resolution > this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE))
      throw new Error('Requested render size exceeds GPU capabilities.');
    this.r = resources(this.gl, config.resolution);
    this.graphics = graphicsName(this.gl);
    this.frames = this.draws = this.confirmations = 0;
    await this.resume();
  }
  private tick = (now: number): void => {
    if (!this.running || !this.gl || !this.r || !this.config) return;
    const gl = this.gl,
      size = this.config.resolution;
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.r.framebuffer);
      gl.uniform1f(gl.getUniformLocation(this.r.program, 'time'), now / 1000);
      gl.uniform1i(gl.getUniformLocation(this.r.program, 'complexity'), this.config.complexity);
      for (let i = 0; i < this.config.passes; i++) {
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.draws++;
      }
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.r.framebuffer);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      gl.blitFramebuffer(0, 0, size, size, 0, 0, size, size, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      this.frames++;
      if (this.fence && gl.clientWaitSync(this.fence, 0, 0) === gl.WAIT_FAILED)
        throw new Error('GPU completion fence failed.');
      if (this.fence) {
        const status = gl.clientWaitSync(this.fence, 0, 0);
        if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
          gl.deleteSync(this.fence);
          this.fence = null;
          this.confirmations++;
          this.activity({ frames: this.frames, draws: this.draws, confirmedFences: this.confirmations });
          this.lastReport = now;
        }
      }
      if (!this.fence && now - this.lastReport >= 1000) {
        if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL reported a rendering error.');
        this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        if (!this.fence) throw new Error('Could not create a GPU completion fence.');
      }
      this.frame = requestAnimationFrame(this.tick);
    } catch (error) {
      this.pause();
      this.error(String(error));
    }
  };
  pause(): void {
    this.running = false;
    cancelAnimationFrame(this.frame);
  }
  async resume(): Promise<void> {
    if (!this.gl || !this.r || !this.config || this.gl.isContextLost())
      throw new Error('GPU context has not restored.');
    this.running = true;
    this.lastReport = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  }
  async stop(): Promise<void> {
    this.dispose();
  }
  dispose(): void {
    this.pause();
    if (this.gl && !this.gl.isContextLost()) {
      if (this.fence) this.gl.deleteSync(this.fence);
      if (this.r) release(this.gl, this.r);
    }
    this.fence = null;
    this.r = undefined;
    this.sessionId = '';
  }
}
