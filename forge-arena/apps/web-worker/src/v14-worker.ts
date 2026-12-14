import {startV14Worker} from './v14-worker-runtime';
import {V14_SCALAR_ENGINE,V14_LEGACY_SCALAR_ENGINE} from './v14-contract';
declare const __FORGE_V14_SCALAR_CORRECTED__:boolean;
startV14Worker(__FORGE_V14_SCALAR_CORRECTED__?V14_SCALAR_ENGINE:V14_LEGACY_SCALAR_ENGINE);
