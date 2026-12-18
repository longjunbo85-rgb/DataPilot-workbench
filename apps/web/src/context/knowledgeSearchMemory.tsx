import {createContext,useContext,useRef,type ReactNode} from 'react';
import type {ProjectSearchKind,ProjectSearchResult,ProjectSearchState} from '@datapilot/contracts';

export interface SearchFilters {
  kind: ProjectSearchKind | '';
  state: ProjectSearchState | '';
  includeHistory: boolean;
}
export interface SearchSnapshot extends SearchFilters {
  projectId: string;
  archived: boolean;
  query: string;
  data: ProjectSearchResult | null;
}
interface ReturnFocus {identity:string;top:number;entry:string}
interface Memory {snapshot:SearchSnapshot|null; restore:ReturnFocus|null}
const SearchMemory=createContext<{current:Memory}|null>(null);

/** Mounted under the main workspace's project key, never in browser storage.
 * One snapshot in memory; leaving the project throws it away, even on Back. */
export function KnowledgeSearchMemory({children}:{children:ReactNode}){
  const cache=useRef<Memory>({snapshot:null,restore:null});
  return <SearchMemory.Provider value={cache}>{children}</SearchMemory.Provider>;
}
export function useKnowledgeSearchMemory(){return useContext(SearchMemory);}
export function invalidateKnowledgeSearch(cache:ReturnType<typeof useKnowledgeSearchMemory>,projectId:string){
  if(cache?.current.snapshot?.projectId===projectId){
    cache.current.snapshot={...cache.current.snapshot,data:null};cache.current.restore=null;
  }
}
