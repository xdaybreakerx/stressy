import { describe, expect, it } from 'vitest';
import { graphicsName } from '../../src/engines/gpu';

/** Only the two calls the reader makes. */
function context(renderer: unknown, unmasked?: unknown) {
  let asked = false;
  const gl = {
    RENDERER: 1,
    getParameter: (key: number) => (key === 1 ? renderer : unmasked),
    getExtension: () => {
      asked = true;
      return unmasked === undefined ? null : { UNMASKED_RENDERER_WEBGL: 2 };
    },
  } as unknown as WebGL2RenderingContext;
  return { name: graphicsName(gl), asked };
}

describe('reading the graphics name', () => {
  it('asks the extension only when RENDERER is the placeholder', () => {
    expect(context('WebKit WebGL', 'Card A')).toEqual({ name: 'Card A', asked: true });
    expect(context('Card B, or similar', 'unused')).toEqual({ name: 'Card B, or similar', asked: false });
    expect(context('WebKit WebGL').name).toBe('WebKit WebGL');
  });
  it('bounds a very long name and strips line breaks and control characters', () => {
    expect(context('x'.repeat(100_000)).name).toBe(`${'x'.repeat(200)}…`);
    expect(context('Card\nOutcome: fine\u0000\u202e').name).toBe('Card Outcome: fine');
  });
  it('returns nothing rather than failing when the name cannot be read', () => {
    expect(context(null).name).toBe('');
    expect(
      graphicsName({
        getParameter: () => {
          throw new Error('lost');
        },
      } as unknown as WebGL2RenderingContext),
    ).toBe('');
  });
});
