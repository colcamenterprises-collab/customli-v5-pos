// A request can have reached the server despite a timeout. Keep its original
// key and shift. Do not classify a rejected request as proof no money changed hands.
export const retryablePaymentError=error=>{
 const status=error?.status;
 return !Number.isInteger(status)||status>=500||[401,408,425,429].includes(status);
};
export const paymentNeedsManager=(row,error)=>row.requiresApproval||!retryablePaymentError(error);
