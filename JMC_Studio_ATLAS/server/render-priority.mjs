import {constants,setPriority} from 'node:os';
// Only batch-render children, never the live ASIO process or its plugin workers.
// Windows below-normal priority and POSIX nice level are best-effort.
export function lowerRenderPriority(child){
 if(!child?.pid)return false;
 try{setPriority(child.pid,constants.priority.PRIORITY_BELOW_NORMAL);return true;}
 catch{return false;}
}
