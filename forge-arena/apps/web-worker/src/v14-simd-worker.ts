import {startV14Worker} from './v14-worker-runtime';
import {V14_SIMD_ENGINE} from './v14-contract';
declare const __FORGE_V14_SIMD_AVAILABLE__:boolean;
if(!__FORGE_V14_SIMD_AVAILABLE__)throw Error('SIMD engine not included in this build');
startV14Worker(V14_SIMD_ENGINE);
