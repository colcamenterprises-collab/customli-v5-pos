package io.customli.pos;

/** Only the server's Bluetooth bit-image encoding is accepted on the raw receipt
 * path. In particular, an arbitrary ESC p / DLE DC4 stream is not a receipt.
 * Raster payload remains binary; authenticated digest verification is required
 * separately so JavaScript cannot inject arbitrary raster data either.
 */
final class EscPosRasterGuard {
  private static boolean at(byte[] data,int i,int... expected){
    if(i<0||i+expected.length>data.length)return false;
    for(int n=0;n<expected.length;n++)if((data[i+n]&255)!=expected[n])return false;
    return true;
  }
  static boolean allowed(byte[] data){
    if(data==null||data.length>600000||!at(data,0,27,64,27,97,0,27,51,24))return false;
    int i=8,count=0,width=0;
    while(at(data,i,27,42,33)){
      if(i+5>data.length)return false;
      int w=(data[i+3]&255)|((data[i+4]&255)<<8);
      if((w!=384&&w!=576)||(width!=0&&w!=width))return false;
      width=w;i+=5+3*w;
      if(!at(data,i,10))return false;
      i++;count++;
    }
    // Native server profile has no cutter or extra command suffix.
    return count>0&&at(data,i,27,50,10,10)&&i+4==data.length;
  }
}
