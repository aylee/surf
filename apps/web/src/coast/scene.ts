import vertex from "./coast.vert?raw";
import fragment from "./coast.frag?raw";
import { coastMesh, crest, framing, halfSpan, bottomScale } from "./terrain";
export type Pose = { bearing: number; tilt: number; zoom: number };
export type Layer = {
  from: number | null | undefined;
  period: number | null | undefined;
  height: number | null | undefined;
};
export function mountScene(canvas: HTMLCanvasElement, grid: Float32Array) {
  const gl = canvas.getContext("webgl2", {
    antialias: true,
    alpha: true,
    preserveDrawingBuffer: true,
  });
  if (!gl) throw new Error("3D rendering unavailable");
  const program = gl.createProgram()!;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
      throw new Error(gl.getShaderInfoLog(shader) ?? "Invalid relief shader");
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS))
    throw new Error("Unable to link relief shaders");
  gl.useProgram(program);
  const { vertices, indices } = coastMesh(grid);
  const points = gl.createBuffer(),
    triangles = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, points);
  gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, triangles);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  for (const [i, n, offset] of [
    [0, 3, 0],
    [1, 2, 3],
    [2, 3, 5],
  ] as const) {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, n, gl.FLOAT, false, 32, offset * 4);
  }
  const uniform = (key: string) => gl.getUniformLocation(program, key);
  const camera = uniform("camera"),
    sea = uniform("sea"),
    scale = uniform("scale"),
    floorMix = uniform("floorMix");
  const max = grid.reduce((a, b) => Math.max(a, b), 0);
  const exaggeration = Math.min(5, 1050 / Math.max(1, max));
  gl.enable(gl.DEPTH_TEST);
  return {
    exaggeration,
    resize() {
      const ratio = Math.min(window.devicePixelRatio, 2);
      canvas.width = Math.round(canvas.clientWidth * ratio);
      canvas.height = Math.round(canvas.clientHeight * ratio);
      gl.viewport(0, 0, canvas.width, canvas.height);
    },
    draw(pose: Pose, layer: Layer, elapsed: number, floor: number) {
      const yaw = (pose.bearing * Math.PI) / 180;
      const pitch = (pose.tilt * Math.PI) / 180;
      const zoom = pose.zoom * framing;
      gl.uniform4f(camera, Math.sin(yaw), Math.cos(yaw), Math.sin(pitch), Math.cos(pitch));
      gl.uniform4f(
        scale,
        zoom,
        (zoom * canvas.width) / canvas.height,
        exaggeration / halfSpan,
        bottomScale / halfSpan,
      );
      gl.uniform1f(floorMix, floor);
      const wave = crest(layer.from, layer.period);
      if (wave && layer.height != null && layer.height > 0) {
        // Display phase increases with time, so crests travel away from the source bearing.
        const cycles = halfSpan / wave.wavelength;
        gl.uniform4f(
          sea,
          wave.east * cycles,
          wave.north * cycles,
          elapsed / wave.period,
          Math.min(0.0075, layer.height * 0.0006),
        );
      } else gl.uniform4f(sea, 0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.drawElements(gl.TRIANGLE_STRIP, indices.length, gl.UNSIGNED_INT, 0);
    },
    destroy() {
      gl.deleteBuffer(points);
      gl.deleteBuffer(triangles);
      gl.deleteProgram(program);
    },
  };
}
