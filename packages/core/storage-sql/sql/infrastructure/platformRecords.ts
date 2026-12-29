import type { DataScope, SqlExecutor } from '../../../contracts/persistence.js'

export type RecordTable = 'execution_policies' | 'workflow_plans' | 'platform_events' | 'owner_decisions' |
  'plugin_records' | 'node_operations' | 'attachment_records' | 'butler_records' | 'automation_rules' | 'evaluation_records' |
  'coordinator_children' | 'coordinator_questions' | 'coordinator_merges' | 'coordinator_reservations'
type Row = {record_id:string;state_code:string;revision_no:number|string;updated_ms:number|string;payload_json:string}
export interface PlatformRecord<T> {id:string;revision:number;state:string;updatedMs:number;value:T}
const columns='record_id,state_code,revision_no,updated_ms,payload_json'
const partition='tenant_id=? AND owner_user_id=?'
function decode<T>(row:Row):PlatformRecord<T> {
  return {id:row.record_id,state:row.state_code,revision:Number(row.revision_no),updatedMs:Number(row.updated_ms),value:JSON.parse(row.payload_json) as T}
}
/** Table is chosen by host code. Callers may lend an existing physical transaction. */
export function platformRecords(sql:SqlExecutor, scope:DataScope, table:RecordTable) {
  const owner=[scope.tenantId,scope.ownerUserId]
  const filter=partition+' AND record_id=?'
  async function get<T>(id:string,lock=false) {
    const row=await sql.one<Row>('SELECT '+columns+' FROM '+table+' WHERE '+filter+(lock?sql.forUpdate:''),[...owner,id])
    return row && decode<T>(row)
  }
  async function list<T>(state?:string,limit=100) {
    if(!Number.isInteger(limit)||limit<1||limit>1000) throw new Error('Invalid page size')
    const rows=await sql.query<Row>('SELECT '+columns+' FROM '+table+' WHERE '+partition+
      (state===undefined?'':' AND state_code=?')+' ORDER BY updated_ms DESC,record_id LIMIT '+limit,
      state===undefined?owner:[...owner,state])
    return rows.map(row=>decode<T>(row))
  }
  async function put<T>(id:string,state:string,value:T,expected=0):Promise<PlatformRecord<T>> {
    const json=JSON.stringify(value), now=Date.now()
    if(!id || id.length>128 || !state || state.length>128 || !json || Buffer.byteLength(json)>1024*1024 ||
      !Number.isSafeInteger(expected) || expected<0) throw new Error('Invalid platform record')
    const changed=expected===0
      ? await sql.execute('INSERT INTO '+table+' (tenant_id,owner_user_id,actor_user_id,'+columns+') VALUES (?,?,?,?,?,?,?,?)',
        [...owner,scope.actorUserId,id,state,1,now,json])
      : await sql.execute('UPDATE '+table+' SET actor_user_id=?,state_code=?,revision_no=revision_no+1,updated_ms=?,payload_json=? WHERE '+
        filter+' AND revision_no=?',[scope.actorUserId,state,now,json,...owner,id,expected])
    if(changed!==1) throw new Error('Stale platform record')
    return {id,state,revision:expected+1,updatedMs:now,value}
  }
  async function remove(id:string,revision:number) {
    return (await sql.execute('DELETE FROM '+table+' WHERE '+filter+' AND revision_no=?',[...owner,id,revision]))===1
  }
  return {get,list,put,remove}
}
