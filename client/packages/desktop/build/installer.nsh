# electron-builder includes this file in the Windows installer by name.
#
# The installer is one-click and per-user. Up to 0.4.15 it was a wizard that
# could also install for all users, into Program Files and HKLM. A one-click
# installer ignores such an install and adds a per-user copy next to it, so the
# macros below find it and upgrade it in place. A per-user install in a custom
# folder needs nothing here: electron-builder reads its folder from HKCU.

# Makes electron-builder define setInstallModePerAllUsers.
!define INSTALL_MODE_PER_ALL_USERS_REQUIRED

# One-click names the install folder after the npm package ("@mezadesktop").
# Keep the wizard's default, "Meza".
!undef APP_FILENAME
!define APP_FILENAME "${PRODUCT_FILENAME}"

!ifndef BUILD_UNINSTALLER
  # 1 when this run upgrades an all-users install. A user who also has a
  # per-user copy gets that one updated instead, with no admin prompt.
  Var upgradeAllUsers
!endif

# Both steps below run the installer again and wait for it. They can't wait
# until customInit: by then this process holds the single-installer mutex, and
# the second one would see that and quit.
!macro preInit
  !ifndef BUILD_UNINSTALLER
    SetRegView 64 # electron-builder does this too, but only after preInit

    # $R0 is the folder of the install to upgrade, if there is one.
    StrCpy $upgradeAllUsers 0
    ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${if} ${UAC_IsInnerInstance}
      # Elevated below. HKCU can belong to another account here, so ignore it.
      StrCpy $upgradeAllUsers 1
      ${ifNot} ${UAC_IsAdmin}
        SetErrorLevel 1
        Quit
      ${endIf}
    ${elseIf} $R0 == ""
      ReadRegStr $R0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${if} $R0 != ""
        StrCpy $upgradeAllUsers 1
      ${endIf}
    ${endIf}

    # --force-run means the app closed for this update. If the update fails or
    # the admin prompt is declined, open the installed version again.
    # /NCRC: this process has already checked the file.
    ${StdUtils.TestParameter} $R1 "supervised"
    ${if} ${isForceRun}
    ${andIf} $R1 != "true"
      ${GetParameters} $R1
      StrCpy $R2 1
      ExecWait '"$EXEPATH" /NCRC $R1 --supervised' $R2
      ${if} $R2 != 0
      ${andIf} ${FileExists} "$R0\${APP_EXECUTABLE_FILENAME}"
        ${StdUtils.ExecShellAsUser} $0 "$R0\${APP_EXECUTABLE_FILENAME}" "open" ""
      ${endIf}
      SetErrorLevel $R2
      Quit
    ${endIf}

    ${if} $upgradeAllUsers == 1
    ${andIfNot} ${UAC_IsAdmin}
      # Sets $0 to 0 and $1 to 1 if it ran, and $2 to its exit code.
      !insertmacro UAC_RunElevated
      ${if} $0 != 0
      ${orIf} $1 != 1
        StrCpy $2 1
      ${endIf}
      SetErrorLevel $2
      Quit
    ${endIf}
  !endif
!macroend

!macro customInit
  ${if} $upgradeAllUsers == 1
    !insertmacro setInstallModePerAllUsers
  ${endIf}
!macroend

# The uninstaller must clean up HKLM and the shared shortcuts for an all-users
# install. Windows and the installer pass /allusers; someone opening the file
# directly passes nothing, so compare the folder it is in. That is $OUTDIR:
# electron-builder has already pointed $INSTDIR at the per-user folder. It only
# elevates itself for an all-users install.
!macro customUnInit
  ReadRegStr $R0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} ${isForAllUsers}
  ${orIf} ${UAC_IsInnerInstance}
  ${orIf} $OUTDIR == $R0
    !insertmacro setInstallModePerAllUsers
  ${endIf}
!macroend
