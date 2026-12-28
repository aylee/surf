import { describe, expect, it } from "vitest";
import { decodeGrid, edge, sample, shadeRelief } from "./relief";
import { coastMesh, crest, halfSpan, project } from "./terrain";

describe("NOAA terrain and plotted wave direction", () => {
  it("reads little-endian decimeters and fails closed on missing or truncated samples", () => {
    const bytes = new ArrayBuffer(edge * edge * 2);
    const view = new DataView(bytes);
    view.setInt16(0, -125, true);
    view.setInt16(2, 10, true);
    const grid = decodeGrid(bytes);
    expect(sample(grid, 0, 0)).toBe(-12.5);
    expect(sample(grid, 0.5, 0)).toBe(-5.75);
    expect(shadeRelief(grid, 4)).toHaveLength(4 * 4 * 4);
    expect(() => decodeGrid(bytes.slice(0, -2))).toThrow(/Incomplete/);
    view.setInt16(bytes.byteLength - 2, -32768, true);
    expect(() => decodeGrid(bytes)).toThrow(/Missing/);
  });

  it("keeps enclosed depressions dry, including diagonal channels", () => {
    const grid = new Float32Array(edge * edge).fill(1);
    const coast = edge * 37;
    for (const k of [coast, coast + 1, coast + 2, coast + edge + 3, coast + 10]) grid[k] = -4;
    const { wet, vertices, indices } = coastMesh(grid);
    expect(wet[coast + 2]).toBe(1);
    expect(wet[coast + edge + 3]).toBe(0);
    expect(wet[coast + 10]).toBe(0);
    expect(vertices[0]).toBe(-1);
    expect(vertices[1]).toBe(1);
    expect(Array.from(indices.slice(0, 4))).toEqual([0, edge, 1, edge + 1]);
    expect(indices[2 * edge]).toBe(0xffffffff);
    expect(indices.at(-1)).toBe(0xffffffff);
  });

  it("uses the incoming bearing, deep water period spacing and explicit gaps", () => {
    expect(crest(0, 10)).toMatchObject({ east: 0, north: 1 });
    expect(crest(270, 14)?.east).toBeCloseTo(-1);
    expect(crest(270, 14)?.north).toBeCloseTo(0);
    expect(crest(90, 10)?.wavelength).toBeCloseTo(156.13, 1);
    expect(crest(0, 20)?.wavelength).toBeCloseTo(4 * crest(0, 10)!.wavelength);
    expect(crest(null, 10)).toBeNull();
    expect(crest(270, 0)).toBeNull();
    expect(crest(270, NaN)).toBeNull();
  });

  it("holds markers on the surface unless the seafloor is selected", () => {
    const grid = new Float32Array(edge * edge).fill(-23);
    const pose = { bearing: 180, tilt: 45, zoom: 1 };
    const pin = project(grid, pose, 3, false)!;
    expect(pin.left).toBe(50);
    expect(project(grid, pose, 3, true)!.top).toBeGreaterThan(pin.top);
    expect(project(grid, pose, 3, false, 200)!.left).toBeGreaterThan(pin.left);
    expect(project(grid, pose, 3, false, 0, 200)!.top).toBeLessThan(pin.top);
    expect(project(grid, pose, 3, false, halfSpan, 0)).toBeUndefined();
  });
});
