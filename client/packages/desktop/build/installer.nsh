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

# Upgrading an all-users install needs admin rights. This can't wait until
# customInit: by then this process holds the single-installer mutex, and the
# elevated copy of it would see that and quit.
!macro preInit
  !ifndef BUILD_UNINSTALLER
    SetRegView 64
    ReadRegStr $R0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${if} $R0 != ""
    ${andIfNot} ${UAC_IsAdmin}
      ${if} ${UAC_IsInnerInstance}
        # The account picked in the UAC prompt is not an admin.
        SetErrorLevel 0x666666
        Quit
      ${endIf}
      !insertmacro UAC_RunElevated
      # $0 is 0 and $1 is 1 when the elevated copy ran. $2 is its exit code.
      ${if} $0 != 0
      ${orIf} $1 != 1
      ${orIf} $2 != 0
        # Declined or failed. Reopen the version that closed for the update.
        ${if} ${isForceRun}
        ${andIf} ${FileExists} "$R0\${APP_EXECUTABLE_FILENAME}"
          Exec '"$R0\${APP_EXECUTABLE_FILENAME}"'
        ${endIf}
      ${endIf}
      Quit
    ${endIf}
  !endif
!macroend

!macro customInit
  ReadRegStr $R0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $R0 != ""
    !insertmacro setInstallModePerAllUsers
    # This also removes a per-user copy, if there is one. Without this value
    # its shortcuts go too, instead of staying behind with no target.
    DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" KeepShortcuts
  ${endIf}
!macroend

# The uninstaller must clean up HKLM and the shared shortcuts for an all-users
# install. Windows and the installer pass /allusers; someone opening the file
# directly passes nothing.
!macro customUnInit
  ReadRegStr $R0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ReadRegStr $R1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $R0 != ""
  ${andIf} $R1 == ""
  ${orIf} ${isForAllUsers}
    !insertmacro setInstallModePerAllUsers
  ${endIf}
!macroend
