import { describe, expect, it } from 'vitest';
import { Float64Controller, ExprControllerError } from '../../packages/controller-vm/src/expr-v14';

const make = (statements: string[], expr: string, state: Record<string,number> = {}, sensors: string[] = []) =>
  new Float64Controller({version:'expr-1.0',state,statements,outputs:{motor:{mode:'drive',expr}}}, sensors, ['motor','other']);

describe('v1.4 Float64 expression controller', () => {
  it('implements precedence, right-associative conditionals, and numeric booleans', () => {
    const c=make(['a = 2 + 3 * 4','b = 10 - 3 - 2','c = 0 ? 8 : 1 ? 9 : 7'], '(a+b+c)/28');
    expect(c.step(0,true,new Map()).driveOutputs.get('motor')).toBe(1);
    expect(make([], '1 < 2 && !0').step(0,true,new Map()).driveOutputs.get('motor')).toBe(1);
  });
  it('persists state in statement order and clears unpowered outputs', () => {
    const c=make(['s = s + dt','x = s','s = s + dt'],'x',{s:0});
    const a=c.step(0,true,new Map());
    expect(a.driveOutputs.get('motor')).toBeCloseTo(4/120,12);
    expect(a.driveOutputs.get('other')).toBe(0);
    expect(c.snapshot().get('s')).toBeCloseTo(8/120,12);
    expect(c.step(4,false,new Map()).driveOutputs.get('motor')).toBe(0);
    expect(c.snapshot().get('s')).toBeCloseTo(8/120,12);
    expect(c.step(8,true,new Map()).driveOutputs.get('motor')).toBeCloseTo(12/120,12);
    c.reset();
    expect(c.snapshot().get('s')).toBe(0);
  });
  it('short-circuits unused branches without producing domain diagnostics', () => {
    const c=make(['a = 0 && sqrt(-1)','b = 1 || 1/0'],'1 ? a+b : 1%0');
    const r=c.step(0,true,new Map());
    expect(r.driveOutputs.get('motor')).toBe(1);
    expect(r.diagnostics.size).toBe(0);
  });
  it('recovers from nonfinite operations and domain errors with zero', () => {
    const c=make(['a = 1/0','b = 1e308*1e308','s = sqrt(-1)'],'a+b+s',{s:1});
    const r=c.step(0,true,new Map());
    expect(r.diagnostics.has('MATH_DOMAIN')).toBe(true);
    expect(r.diagnostics.has('NON_FINITE')).toBe(true);
    expect(r.driveOutputs.get('motor')).toBe(0);
    expect(c.snapshot().get('s')).toBe(0);
  });
  it('uses signed remainder, half-away rounding, and bounded math', () => {
    expect(make([], 'round(-0.5)').step(0,true,new Map()).driveOutputs.get('motor')).toBe(-1);
    expect(make([], '(-3%2)/2').step(0,true,new Map()).driveOutputs.get('motor')).toBe(-0.5);
    expect(make([], 'clamp(0.4, 0, 0.2)').step(0,true,new Map()).driveOutputs.get('motor')).toBe(0.2);
  });
  it('handles declared hyphenated IDs and explicit subtraction', () => {
    const c=make([], 'a-b - a',{},['a-b','a']);
    expect(c.step(0,true,new Map([['a-b',0.75],['a',0.25]])).driveOutputs.get('motor')).toBe(0.5);
  });
  it('rejects undeclared names, arbitrary syntax, bad arities and assignment collisions', () => {
    for(const expr of ['missing','sqrt(1,2)','pow(2,2)','a.b','1;2','constructor(1)','1e999','1==2==']) {
      expect(()=>make([],expr)).toThrow(ExprControllerError);
    }
    expect(()=>make(['a = b','b = 1'],'a')).toThrow(ExprControllerError);
    expect(()=>make(['a = 1','a = 2'],'a')).toThrow(ExprControllerError);
    expect(()=>make(['time = 1'],'time')).toThrow(ExprControllerError);
    expect(()=>make(['x = 1'],'x',{},['x'])).toThrow(ExprControllerError);
  });
  it('rejects invalid runtime sensors without committing state', () => {
    const c=make(['s = s + 1'],'sensor',{s:0},['sensor']);
    expect(()=>c.step(0,true,new Map([['sensor',Infinity]]))).toThrow(ExprControllerError);
    expect(c.snapshot().get('s')).toBe(0);
  });
  it('bounds AST and source globally', () => {
    const huge=Array.from({length:520},()=> '1').join('+');
    expect(()=>make([],huge)).toThrow(/AST node limit/);
    expect(()=>make([], ' '.repeat(16385)+'1')).toThrow(/Source limit/);
    expect(()=>make([], '('.repeat(129)+'1'+')'.repeat(129))).toThrow(/nesting limit/);
    expect(()=>make(Array.from({length:129},(_,i)=>'a'+i+' = 0'),'0')).toThrow(/Statement limit/);
  });
  it('clamps brake output and keeps drive zero', () => {
    const c=new Float64Controller({version:'expr-1.0',state:{},statements:[],outputs:{motor:{mode:'brake',expr:'2'}}},[],['motor']);
    const r=c.step(0,true,new Map());
    expect(r.brakeOutputs.get('motor')).toBe(1);
    expect(r.driveOutputs.get('motor')).toBe(0);
  });
});
