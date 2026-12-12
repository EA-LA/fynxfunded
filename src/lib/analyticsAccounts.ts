import { publicAccountReference } from "@/lib/publicReferences";
import type { Challenge } from "@/services/types";
const STATUS_WORD:Record<string,string>={funded:"Funded",active:"In evaluation",passed:"Passed · in review",failed:"Ended",expired:"Ended"};
const STATUS_ORDER=["funded","active","passed"];
/** Accounts for the Analytics picker: live ones first (funded, in evaluation, in review), then ended ones; newest first within each. */
export function analyticsAccounts(challenges:Challenge[]){
  const rank=(c:Challenge)=>{const i=STATUS_ORDER.indexOf(c.status);return i<0?STATUS_ORDER.length:i};
  const time=(c:Challenge)=>{const t=Date.parse(c.startDate||"");return Number.isFinite(t)?t:0};
  return challenges.filter(c=>c.challengeId).slice().sort((a,b)=>rank(a)-rank(b)||time(b)-time(a)).map(c=>{
    const ref=publicAccountReference(c),size=Number.isFinite(c.accountSize)?`$${Number(c.accountSize).toLocaleString("en-US")}`:"";
    return {id:c.challengeId,label:[ref||c.name||"Account",ref&&size?size:"",STATUS_WORD[c.status]??c.status].filter(Boolean).join(" · ")};
  });
}
