# Next regular Android Test release

The temporary Test-only 1.2.12 / 10024 native navigation bootstrap must precede the next regular Test release. This main successor sets Test **1.2.13 / 10025** so a device on 10024 can upgrade without clearing data. Production remains version **1.2.12 / 10024** with original package identity and launcher.

The native phone navigation fix is applied over the exact #148 launcher/Android updates. Existing signed staged availability and backend capability/rollback rules are preserved; the higher version alone is not authorization to publish. Run complete exact protected tests, release evidence, separate Test signing/publication and device acceptance before changing any distribution pointer. No production publication until independently approved.
