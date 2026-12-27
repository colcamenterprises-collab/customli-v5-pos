package io.customli.pos;
import java.io.ByteArrayOutputStream;
import java.util.Arrays;
final class EscPosRasterGuardTest {
 static void expect(boolean expected,byte[] v){if(EscPosRasterGuard.allowed(v)!=expected)throw new AssertionError("Unexpected raster guard result");}
 static byte[] valid(int width) throws Exception{
  ByteArrayOutputStream b=new ByteArrayOutputStream();
  b.write(new byte[]{27,64,27,97,0,27,51,24});b.write(new byte[]{27,42,33,(byte)(width&255),(byte)(width>>8)});
  byte[] raster=new byte[width*3];raster[8]=27;raster[9]=112; // binary image data is not an ESC/POS command
  b.write(raster);b.write(new byte[]{10,27,50,10,10});return b.toByteArray();
 }
 public static void main(String[] args)throws Exception{
  byte[] v=valid(384),wide=valid(576);expect(true,v);expect(true,wide);
  expect(false,new byte[]{27,112,0,50,(byte)250});
  expect(false,new byte[]{16,20,1,0,1});
  expect(false,Arrays.copyOf(v,v.length-2));
  byte[] appended=Arrays.copyOf(v,v.length+5);appended[v.length]=27;appended[v.length+1]=112;expect(false,appended);
  byte[] changed=v.clone();changed[10]=112;expect(false,changed);
  byte[] badWidth=v.clone();badWidth[11]=1;badWidth[12]=0;expect(false,badWidth);
  byte[] noRaster=new byte[]{27,64,27,97,0,27,51,24,27,50,10,10};expect(false,noRaster);
  System.out.println("PASS Java Bluetooth raster grammar: valid 58/80 mm, reject direct/open-pulse, real-time command, truncated, appended, malformed width, no-image. Payload digest separately enforced.");
 }
}
