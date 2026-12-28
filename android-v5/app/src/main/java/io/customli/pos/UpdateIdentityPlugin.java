package io.customli.pos;

import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.security.MessageDigest;

/** Reports installed package facts only. No installer, download, restart or credential access. */
@CapacitorPlugin(name = "UpdateIdentity")
public class UpdateIdentityPlugin extends Plugin {
  @PluginMethod
  @SuppressWarnings("deprecation")
  public void read(PluginCall call) {
    try {
      String name = getContext().getPackageName();
      String environment;
      if ("io.customli.v5pos".equals(name)) environment = "production";
      else if ("io.customli.v5pos.test".equals(name)) environment = "test";
      else { call.reject("Unsupported application package"); return; }
      PackageManager manager = getContext().getPackageManager();
      PackageInfo info = manager.getPackageInfo(name, Build.VERSION.SDK_INT >= 28
          ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES);
      Signature[] signatures = Build.VERSION.SDK_INT >= 28
          ? (info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners())
          : info.signatures;
      if (signatures == null || signatures.length != 1) { call.reject("Application signing identity is unavailable"); return; }
      byte[] digest = MessageDigest.getInstance("SHA-256").digest(signatures[0].toByteArray());
      StringBuilder hex = new StringBuilder();
      for (byte b : digest) hex.append(String.format(java.util.Locale.ROOT, "%02x", b & 0xff));
      JSObject result = new JSObject();
      result.put("packageName", name);
      result.put("environment", environment);
      result.put("versionName", info.versionName);
      result.put("versionCode", Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : (long) info.versionCode);
      result.put("certificateSha256", hex.toString());
      result.put("sdkInt", Build.VERSION.SDK_INT);
      call.resolve(result);
    } catch (Exception e) { call.reject("Installed application identity could not be read"); }
  }
}
