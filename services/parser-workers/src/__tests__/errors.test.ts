import { describe, it, expect } from 'vitest';
import { classifySinkError } from '../lib/errors.js';

describe('classifySinkError', () => {
  it('treats SQLSTATE 22* and 23* (including wrapped cause) as data errors', () => {
    const utf8Err = Object.assign(new Error('invalid byte sequence'), { code: '22021' });
    const uniqueErr = Object.assign(new Error('duplicate key'), { code: '23505' });
    const drizzleWrapped = Object.assign(new Error('Failed query'), { cause: utf8Err });

    expect(classifySinkError(utf8Err)).toBe('data');
    expect(classifySinkError(uniqueErr)).toBe('data');
    expect(classifySinkError(drizzleWrapped)).toBe('data');
  });

  it('treats connection, pool timeout, SQLSTATE 08/53/57, and unknown errors as transient', () => {
    const connRefused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const connReset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const timedOut = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const sql08 = Object.assign(new Error('connection failure'), { code: '08006' });
    const sql53 = Object.assign(new Error('too many connections'), { code: '53300' });
    const sql57 = Object.assign(new Error('admin shutdown'), { code: '57P01' });
    const poolTimeout = new Error('timeout exceeded when trying to connect');
    const unknown = new Error('Something completely unexpected happened');

    expect(classifySinkError(connRefused)).toBe('transient');
    expect(classifySinkError(connReset)).toBe('transient');
    expect(classifySinkError(timedOut)).toBe('transient');
    expect(classifySinkError(sql08)).toBe('transient');
    expect(classifySinkError(sql53)).toBe('transient');
    expect(classifySinkError(sql57)).toBe('transient');
    expect(classifySinkError(poolTimeout)).toBe('transient');
    expect(classifySinkError(unknown)).toBe('transient');
  });
});
