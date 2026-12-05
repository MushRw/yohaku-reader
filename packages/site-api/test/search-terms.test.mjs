import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_SEARCH_TERMS, intersectByTerm, splitTerms } from '../dist/index.js';

test('splitTerms: 空白（含全角空格、换行）分词', () => {
  assert.deepEqual(splitTerms('慾望 黑絲襪'), ['慾望', '黑絲襪']);
  assert.deepEqual(splitTerms('慾望\u3000黑絲襪'), ['慾望', '黑絲襪']);
  assert.deepEqual(splitTerms('  慾望\t黑絲襪 \n 催眠 '), ['慾望', '黑絲襪', '催眠']);
  assert.deepEqual(splitTerms('单个词'), ['单个词']);
  assert.deepEqual(splitTerms('   '), []);
  assert.deepEqual(splitTerms(''), []);
});

test('splitTerms: 只在去重时忽略大小写，返回原始拼写', () => {
  assert.deepEqual(splitTerms('LICO lico Lico'), ['LICO']);
  assert.deepEqual(splitTerms('TwinBox twinbox 2'), ['TwinBox', '2']);
});

test('splitTerms: 超过上限只取前几个', () => {
  const raw = '一 二 三 四 五 六 七';
  const terms = splitTerms(raw);
  assert.equal(terms.length, MAX_SEARCH_TERMS);
  assert.deepEqual(terms, ['一', '二', '三', '四', '五']);
});

const row = (id, name = '') => ({ id: String(id), name });

test('intersectByTerm: 取交集，保持基准集合的顺序', () => {
  const rows = [row(3), row(1), row(2)];
  const other = new Set(['1', '2', '9']);
  assert.deepEqual(
    intersectByTerm(rows, [other]).map((r) => r.id),
    ['1', '2'],
  );
});

test('intersectByTerm: 多个词条都要命中', () => {
  const rows = [row(1), row(2), row(3)];
  const a = new Set(['1', '2']);
  const b = new Set(['2', '3']);
  assert.deepEqual(
    intersectByTerm(rows, [a, b]).map((r) => r.id),
    ['2'],
  );
});

test('intersectByTerm: 基准集合里重复的行只留一条', () => {
  const rows = [row(1), row(1), row(2)];
  assert.deepEqual(
    intersectByTerm(rows, [new Set(['1', '2'])]).map((r) => r.id),
    ['1', '2'],
  );
});

test('intersectByTerm: 空集合、零词条', () => {
  assert.deepEqual(intersectByTerm([row(1)], [new Set()]), []);
  assert.deepEqual(intersectByTerm([], [new Set(['1'])]), []);
  assert.deepEqual(
    intersectByTerm([row(1), row(2)], []).map((r) => r.id),
    ['1', '2'],
  );
});

test('intersectByTerm: 数字 id 与字符串集合对得上', () => {
  const rows = [{ id: 42, name: 'x' }];
  assert.equal(intersectByTerm(rows, [new Set(['42'])]).length, 1);
});
