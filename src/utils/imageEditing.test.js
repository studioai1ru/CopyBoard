import test from 'node:test';
import assert from 'node:assert/strict';
import { appendImageEdit, cropBounds, imagePoint } from './imageEditing.js';

test('drawing coordinates scale to the image pixels and clamp outside the image', () => {
  const canvas = { width: 1200, height: 800, getBoundingClientRect: () => ({ left: 40, top: 60, width: 600, height: 400 }) };
  assert.deepEqual(imagePoint({ clientX: 340, clientY: 260 }, canvas), { x: 600, y: 400 });
  assert.deepEqual(imagePoint({ clientX: -20, clientY: 900 }, canvas), { x: 0, y: 800 });
});

test('crop works in either drag direction, rounds outward, and stays within image bounds', () => {
  assert.deepEqual(cropBounds({ x: 80.5, y: 70.2 }, { x: 10.2, y: 20.9 }, 100, 100), { x: 10, y: 20, width: 71, height: 51 });
  assert.deepEqual(cropBounds({ x: -20, y: -10 }, { x: 150, y: 120 }, 100, 100), { x: 0, y: 0, width: 100, height: 100 });
  assert.deepEqual(cropBounds({ x: 100, y: 100 }, { x: 100, y: 100 }, 100, 100), { x: 99, y: 99, width: 1, height: 1 });
});

test('a new edit after undo drops the redo branch and bounded history remains navigable', () => {
  assert.deepEqual(appendImageEdit(['original', 'drawn', 'cropped'], 1, 'rotated'), { history: ['original', 'drawn', 'rotated'], index: 2 });
  const result = appendImageEdit(Array.from({ length: 30 }, (_, index) => String(index)), 29, 'next');
  assert.equal(result.history.length, 30);
  assert.equal(result.index, 29);
  assert.equal(result.history[0], '1');
  assert.equal(result.history[result.index], 'next');
});
