/** Private management lifecycle coordination, never business/source authority. */
export interface AdministrativeSettlementLease{readonly kind:'administrative-settlement/1'}
export interface AdministrativeSettlementProcess{readonly pid:number;readonly created:string}
export interface AdministrativeSettlementHooks{
    current():void;
    attached(lease:AdministrativeSettlementLease):void;
    pendingIO():number;
    cleanupPending():boolean;
    ownerClosed():boolean;
    cleanup():Promise<void>;
}
export type AdministrativeSettlementReservation=
    |{readonly status:'reserved';readonly lease:AdministrativeSettlementLease}
    |{readonly status:'busy'}
    |{readonly status:'cleanup-failed';readonly error:unknown}
    |{readonly status:'conflict'};
