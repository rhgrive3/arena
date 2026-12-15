/**
 * v1.4 expression controller compiler/interpreter. Kept alongside the v1.3
 * controller for explicit versioned geometry validation and execution.
 */
import { controllerMath } from '@forge-arena/math';

type Fn = keyof typeof controllerMath;
const arity: Readonly<Record<Fn, number>> = Object.freeze({
  abs:1, min:2, max:2, clamp:3, sign:1, floor:1, ceil:1,
  round:1, sin:1, cos:1, atan2:2, sqrt:1,
});
const identifier = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const reserved = new Set(['time','dt', ...Object.keys(arity), 'constructor','prototype']);
const precedence = new Map<string,number>([
  ['||',2],['&&',3],['==',4],['!=',4],['<',5],['<=',5],['>',5],['>=',5],
  ['+',6],['-',6],['*',7],['/',7],['%',7],
]);

type Expr =
  | { readonly kind:'number'; readonly value:number }
  | { readonly kind:'variable'; readonly name:string }
  | { readonly kind:'unary'; readonly op:string; readonly child:Expr }
  | { readonly kind:'binary'; readonly op:string; readonly left:Expr; readonly right:Expr }
  | { readonly kind:'conditional'; readonly cond:Expr; readonly yes:Expr; readonly no:Expr }
  | { readonly kind:'call'; readonly fn:Fn; readonly args:readonly Expr[] };

type Token = { readonly kind:'number'|'identifier'|'symbol'|'end'; readonly text:string };
type OutputMode = 'drive'|'brake';
interface Statement { readonly name:string; readonly expr:Expr }
interface Output { readonly id:string; readonly mode:OutputMode; readonly expr:Expr }

export interface ExprStep {
  readonly driveOutputs: ReadonlyMap<string,number>;
  readonly brakeOutputs: ReadonlyMap<string,number>;
  readonly diagnostics: ReadonlySet<'MATH_DOMAIN'|'NON_FINITE'>;
}
export class ExprControllerError extends Error {
  constructor(readonly code:'INVALID_DESIGN'|'SIM_NUMERICAL_FAILURE', message:string) {
    super(message);
    this.name='ExprControllerError';
  }
}
function invalid(message:string):never { throw new ExprControllerError('INVALID_DESIGN',message); }
function numerical(message:string):never { throw new ExprControllerError('SIM_NUMERICAL_FAILURE',message); }
function zero(x:number):number { return x===0 ? 0 : x; }
function own(x:object,key:string):boolean { return Object.prototype.hasOwnProperty.call(x,key); }
function obj(x:unknown,label:string):Record<string,unknown> {
  if (x===null||typeof x!=='object'||Array.isArray(x)) invalid(label+' must be an object');
  const proto=Object.getPrototypeOf(x);
  if (proto!==Object.prototype&&proto!==null) invalid(label+' must be a plain object');
  return x as Record<string,unknown>;
}
function exact(x:Record<string,unknown>,keys:readonly string[],label:string):void {
  if (Object.keys(x).length!==keys.length||keys.some(k=>!own(x,k))) invalid(label+' has unexpected or missing keys');
}
function validId(name:string,label:string):void {
  if (!identifier.test(name)) invalid('Invalid '+label+' identifier: '+name);
}

function tokenize(source:string, names:ReadonlySet<string>):Token[] {
  const tokens:Token[]=[];
  // A declared hyphenated identifier is matched before subtraction, longest first.
  // Spaces around '-' disambiguate arithmetic when the combined name is declared.
  const hyphenNames=[...names].filter(x=>x.includes('-')).sort((a,b)=>b.length-a.length||(a<b?-1:a>b?1:0));
  let offset=0;
  while(offset<source.length) {
    const rest=source.slice(offset);
    const ws=/^[ \t\r\n]+/.exec(rest);
    if(ws){offset+=ws[0].length;continue;}
    const numeric=/^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/.exec(rest);
    if(numeric){tokens.push({kind:'number',text:numeric[0]});offset+=numeric[0].length;continue;}
    const hyphen=hyphenNames.find(n=>rest.startsWith(n)&&!/[A-Za-z0-9_]/.test(rest[n.length]??''));
    if(hyphen){tokens.push({kind:'identifier',text:hyphen});offset+=hyphen.length;continue;}
    const id=/^[A-Za-z][A-Za-z0-9_]*/.exec(rest);
    if(id){tokens.push({kind:'identifier',text:id[0]});offset+=id[0].length;continue;}
    const op=/^(?:&&|\|\||==|!=|<=|>=|[+\-*/%<>()!?:,])/.exec(rest);
    if(op){tokens.push({kind:'symbol',text:op[0]});offset+=op[0].length;continue;}
    invalid('Invalid expression token at '+offset);
  }
  tokens.push({kind:'end',text:''});
  return tokens;
}

function compileExpression(source:string, names:ReadonlySet<string>, budget:{nodes:number}):Expr {
  const tokens=tokenize(source,names);
  let index=0;
  const peek=():Token=>tokens[index]!;
  const take=():Token=>tokens[index++]!;
  const accept=(s:string):boolean=>peek().text===s?(index++,true):false;
  const expect=(s:string):void=>{if(!accept(s))invalid('Expected '+s);};
  const node=(x:Expr):Expr=>{
    if(++budget.nodes>1024)invalid('AST node limit exceeded');
    return x;
  };
  const parse=(minimum:number,depth:number):Expr=>{
    // Explicit stack-depth guard prevents deeply parenthesized input exhausting
    // the host stack even when it contributes only one actual AST node.
    if(depth>128)invalid('Expression nesting limit exceeded');
    let left:Expr;
    const t=take();
    if(t.kind==='number'){
      const value=Number(t.text);
      if(!Number.isFinite(value))invalid('Non-finite number literal');
      left=node({kind:'number',value:zero(value)});
    }else if(t.text==='('){
      left=parse(0,depth+1);expect(')');
    }else if(t.text==='+'||t.text==='-'||t.text==='!'){
      left=node({kind:'unary',op:t.text,child:parse(8,depth+1)});
    }else if(t.kind==='identifier'){
      if(accept('(')){
        if(!own(arity,t.text))invalid('Unknown function '+t.text);
        const fn=t.text as Fn;
        const args:Expr[]=[];
        if(!accept(')')){
          do{args.push(parse(0,depth+1));}while(accept(','));
          expect(')');
        }
        if(args.length!==arity[fn])invalid('Wrong arity for '+fn);
        left=node({kind:'call',fn,args});
      }else{
        if(!names.has(t.text))invalid('Unknown variable '+t.text);
        left=node({kind:'variable',name:t.text});
      }
    }else invalid('Expected expression');
    for(;;){
      if(peek().text==='?'&&minimum<=1){
        take();
        const yes=parse(0,depth+1);expect(':');
        const no=parse(1,depth+1);
        left=node({kind:'conditional',cond:left,yes,no});
        continue;
      }
      const p=precedence.get(peek().text);
      if(p===undefined||p<minimum)break;
      const op=take().text;
      left=node({kind:'binary',op,left,right:parse(p+1,depth+1)});
    }
    return left;
  };
  const root=parse(0,0);
  if(peek().kind!=='end')invalid('Unexpected trailing token '+peek().text);
  return root;
}

function evaluate(node:Expr,vars:ReadonlyMap<string,number>,diag:Set<'MATH_DOMAIN'|'NON_FINITE'>):number {
  const sub=(n:Expr):number=>evaluate(n,vars,diag);
  const clean=(x:number):number=>{
    if(!Number.isFinite(x)){diag.add('NON_FINITE');return 0;}
    return zero(x);
  };
  const domain=():number=>{diag.add('MATH_DOMAIN');return 0;};
  switch(node.kind){
    case 'number':return node.value;
    case 'variable':{
      const v=vars.get(node.name);
      if(v===undefined||!Number.isFinite(v))return numerical('Invalid runtime variable '+node.name);
      return v;
    }
    case 'unary':{
      const a=sub(node.child);
      return node.op==='!'?Number(a===0):clean(node.op==='-'?-a:a);
    }
    case 'conditional':return sub(node.cond)!==0?sub(node.yes):sub(node.no);
    case 'binary':{
      const a=sub(node.left);
      if(node.op==='&&')return a===0?0:Number(sub(node.right)!==0);
      if(node.op==='||')return a!==0?1:Number(sub(node.right)!==0);
      const b=sub(node.right);
      switch(node.op){
        case '+':return clean(a+b);
        case '-':return clean(a-b);
        case '*':return clean(a*b);
        case '/':return b===0?domain():clean(a/b);
        case '%':return b===0?domain():clean(a%b);
        case '<':return Number(a<b);
        case '<=':return Number(a<=b);
        case '>':return Number(a>b);
        case '>=':return Number(a>=b);
        case '==':return Number(a===b);
        case '!=':return Number(a!==b);
        default:return numerical('Invalid compiled operator');
      }
    }
    case 'call':{
      const args=node.args.map(sub);
      const a=args[0]!, b=args[1]!, c=args[2]!;
      if(node.fn==='sqrt'&&a<0||node.fn==='clamp'&&b>c)return domain();
      // Arity checked at compile time, and the functions are a closed whitelist.
      const fn=controllerMath[node.fn] as (...xs:number[])=>number;
      return clean(fn(...args));
    }
  }
}

/** Compiles once, runs bounded numeric expressions only, and commits state atomically. */
export class Float64Controller {
  private readonly sensors:readonly string[];
  private readonly actuators:readonly string[];
  private readonly statements:readonly Statement[];
  private readonly outputs:readonly Output[];
  private state:Map<string,number>;
  private readonly initialState:ReadonlyMap<string,number>;

  constructor(raw:unknown,sensorIds:readonly string[],actuatorIds:readonly string[]){
    const spec=obj(raw,'controller');
    exact(spec,['version','state','statements','outputs'],'controller');
    if(spec.version!=='expr-1.0')invalid('Unsupported controller version');
    const stateObj=obj(spec.state,'state');
    if(Object.keys(stateObj).length>64)invalid('State limit exceeded');
    if(!Array.isArray(spec.statements)||spec.statements.length>128)invalid('Statement limit exceeded');
    const outputsObj=obj(spec.outputs,'outputs');
    if(sensorIds.length>32||actuatorIds.length>32)invalid('Sensor or actuator limit exceeded');
    const names=new Set(['time','dt']);
    const addName=(id:string,label:string):void=>{
      validId(id,label);
      if(reserved.has(id)||names.has(id))invalid('Name collision: '+id);
      names.add(id);
    };
    this.sensors=[...sensorIds].sort();
    for(const id of this.sensors)addName(id,'sensor');
    const state=new Map<string,number>();
    for(const id of Object.keys(stateObj).sort()){
      addName(id,'state');
      const value=stateObj[id];
      if(typeof value!=='number'||!Number.isFinite(value))invalid('State must be finite');
      state.set(id,zero(value));
    }
    this.initialState=new Map(state);
    this.state=state;
    this.actuators=[...actuatorIds].sort();
    if(new Set(this.actuators).size!==this.actuators.length)invalid('Duplicate actuator');
    for(const id of this.actuators)validId(id,'actuator');
    const allowedActuators=new Set(this.actuators);
    const budget={nodes:0};
    let bytes=0;
    const source=(rawSource:unknown):string=>{
      if(typeof rawSource!=='string')invalid('Expression must be a string');
      // The grammar is ASCII, so character and UTF-8 byte counts coincide.
      if(/[^\x09\x0a\x0d\x20-\x7e]/.test(rawSource))invalid('Non-ASCII expression');
      bytes+=rawSource.length;
      if(bytes>16384)invalid('Source limit exceeded');
      return rawSource;
    };
    const statements:Statement[]=[];
    for(const rawStatement of spec.statements){
      const statement=source(rawStatement);
      const match=/^\s*([A-Za-z][A-Za-z0-9_-]{0,31})\s*=(?!=)([\s\S]+)$/.exec(statement);
      if(!match)invalid('Expected assignment');
      const name=match[1]!;
      const expr=compileExpression(match[2]!,names,budget);
      if(!state.has(name))addName(name,'temporary');
      statements.push({name,expr});
    }
    this.statements=statements;
    const outputs:Output[]=[];
    for(const id of Object.keys(outputsObj).sort()){
      if(!allowedActuators.has(id))invalid('Unknown output actuator '+id);
      const out=obj(outputsObj[id],'output');
      exact(out,['mode','expr'],'output');
      if(out.mode!=='drive'&&out.mode!=='brake')invalid('Invalid output mode');
      outputs.push({id,mode:out.mode,expr:compileExpression(source(out.expr),names,budget)});
    }
    this.outputs=outputs;
  }

  reset():void {this.state=new Map(this.initialState);}
  snapshot():ReadonlyMap<string,number>{return new Map(this.state);}
  restoreSnapshot(snapshot:ReadonlyMap<string,number>):void{
    if(snapshot.size!==this.initialState.size||[...this.initialState.keys()].some(k=>!Number.isFinite(snapshot.get(k))))return numerical('Invalid controller snapshot');
    this.state=new Map([...this.initialState.keys()].map(k=>[k,zero(snapshot.get(k)!)]));
  }

  step(tick:number,powered:boolean,sensorValues:ReadonlyMap<string,number>):ExprStep{
    if(!Number.isSafeInteger(tick)||tick<0)return numerical('Invalid tick');
    const driveOutputs=new Map(this.actuators.map(id=>[id,0]));
    const brakeOutputs=new Map(this.actuators.map(id=>[id,0]));
    const diagnostics=new Set<'MATH_DOMAIN'|'NON_FINITE'>();
    if(!powered)return {driveOutputs,brakeOutputs,diagnostics};
    const vars=new Map(this.state);
    vars.set('time',tick/120);vars.set('dt',4/120);
    for(const id of this.sensors){
      const v=sensorValues.get(id);
      if(v===undefined||!Number.isFinite(v))return numerical('Missing or non-finite sensor '+id);
      vars.set(id,zero(v));
    }
    for(const s of this.statements)vars.set(s.name,evaluate(s.expr,vars,diagnostics));
    for(const output of this.outputs){
      const value=evaluate(output.expr,vars,diagnostics);
      if(output.mode==='drive')driveOutputs.set(output.id,zero(Math.min(1,Math.max(-1,value))));
      else brakeOutputs.set(output.id,zero(Math.min(1,Math.max(0,value))));
    }
    const next=new Map<string,number>();
    for(const id of this.state.keys())next.set(id,vars.get(id)!);
    this.state=next;
    return {driveOutputs,brakeOutputs,diagnostics};
  }
}
