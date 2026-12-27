// Optional private-host seam. Missing config fails closed; never a package token.
import {openDatabase,transact} from './storage.mjs';
// Tolerated on upper bounds only: a device clock behind the issuer's sees its deadlines as further away.
export const CLOCK_SKEW=5*60000;
export const FEEDBACK_ENDPOINT='https://framebriar-masra91-poc.azurewebsites.net/api';
const HOST_REF=/^[A-Za-z0-9._:-]{1,128}$/;
// The local ref when the host supplies none: durable across reloads, replaced by clearAccess().
function mintedRef({gameId,indexedDB}){
  const name=`framebriar-runtime-enrollment-v1-${encodeURIComponent(FEEDBACK_ENDPOINT)}-${gameId}`;
  async function run(fn){
    const db=await openDatabase({indexedDB,name,upgrade:db=>db.createObjectStore('enrollment')});
    try{return await transact(db,'enrollment','readwrite',(tx,done)=>{const object=tx.objectStore('enrollment'),r=object.get('current');r.onsuccess=()=>done(fn(r.result,object));});}finally{db.close();}
  }
  return {
    current:()=>run((old,object)=>{if(typeof old==='string')return old;const next=crypto.randomUUID();object.put(next,'current');return next;}),
    replace:()=>run((_old,object)=>{const next=crypto.randomUUID();object.put(next,'current');return next;}),
  };
}
// enrollmentRef: optional opaque host value (or function returning it, or null when there is no
// enrollment), stable for one account/enrollment and changed by any switch, like replay's
// storageScope. Without it the SDK can't see an account switch that skips clearAccess().
export async function loadFeedbackRuntime({gameId,buildSha,fetchImpl=fetch,now=()=>Date.now(),enrollmentRef:hostRef,indexedDB=globalThis.indexedDB}) {
  const disabled=Object.freeze({enabled:false});
  const match=value=>value?.v===1 && value.enabled===true && value.gameId===gameId &&
    value.buildSha===buildSha && value.endpoint===FEEDBACK_ENDPOINT;
  const options={cache:'no-store',credentials:'omit',redirect:'error'};
  try {
    const response=await fetchImpl('/framebriar/runtime',{...options,signal:AbortSignal.timeout(10000)});
    if(!response.ok)return disabled;
    const config=await response.json();if(!match(config))return disabled;
    let access,generation=0,rotate=false,rotation=Promise.resolve();
    const minted=hostRef===undefined?mintedRef({gameId,indexedDB}):null;
    const settleRotation=()=>rotation=rotation.catch(()=>{}).then(async()=>{if(rotate){await minted.replace();rotate=false;}});
    async function enrollmentState(){
      if(minted){await settleRotation();return Object.freeze({enrollmentRef:await minted.current(),active:true});}
      const value=typeof hostRef==='function'?await hostRef():hostRef;
      if(value===null)return Object.freeze({enrollmentRef:null,active:false});
      if(typeof value!=='string'||!HOST_REF.test(value)||value==='unbound')throw Error('Invalid host enrollmentRef');
      return Object.freeze({enrollmentRef:value,active:true});
    }
    async function getToken(){
      if(access && Date.parse(access.expiresAt)>now())return access.token;
      access=undefined;
      const ticket=generation;
      try {
        const result=await fetchImpl('/framebriar/access',{...options,method:'POST',
          headers:{'content-type':'application/json'},body:JSON.stringify({v:1,gameId,buildSha}),signal:AbortSignal.timeout(10000)});
        if(!result.ok || ticket!==generation)return undefined;
        const value=await result.json();
        if(ticket!==generation || !match(value) || !Number.isFinite(Date.parse(value.expiresAt)) || Date.parse(value.expiresAt)<=now() ||
          typeof value.token!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token))return undefined;
        access={token:value.token,expiresAt:value.expiresAt};return access.token;
      } catch {return undefined;}
    }
    return Object.freeze({enabled:true,endpoint:FEEDBACK_ENDPOINT,getToken,enrollmentState,
      // The ref is read again after the token, in case the account moved during the handoff.
      async getTokenFor(ref){
        try{
          if((await enrollmentState()).enrollmentRef!==ref)return undefined;
          const ticket=generation,token=await getToken();
          return ticket===generation&&(await enrollmentState()).enrollmentRef===ref?token:undefined;
        }catch{return undefined;}
      },
      clearAccess(){generation++;access=undefined;if(minted){rotate=true;void settleRotation().catch(()=>{});}}});
  } catch {return disabled;}
}
