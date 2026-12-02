!ifndef BUILD_UNINSTALLER
!macro customHeader
  ; This hidden section runs before electron-builder's install/upgrade section,
  ; including silent installs where the directory selection page is skipped.
  Section "-Check installation directory"
    ; A silent machine-wide upgrade relaunches elevated before it writes to Program Files.
    !ifmacrodef setInstallModePerAllUsers
      !ifndef INSTALL_MODE_PER_ALL_USERS
        !ifndef ONE_CLICK
          ${If} $hasPerMachineInstallation == "1"
          ${AndIf} ${Silent}
            ${IfNot} ${UAC_IsAdmin}
              Return
            ${EndIf}
            !insertmacro setInstallModePerAllUsers
          ${EndIf}
        !endif
      !endif
    !endif
    SetDetailsPrint none
    CreateDirectory "$INSTDIR"
    ClearErrors
    GetTempFileName $0 "$INSTDIR"
    IfErrors directoryError

    ; Read LABEL_SECURITY_INFORMATION from a newly created file so that the
    ; check uses the effective inherited label, including on a custom path.
    System::Call 'advapi32::GetNamedSecurityInfoW(w r0, i 1, i 0x10, p 0, p 0, p 0, *p .r1, *p .r2) i.r3'
    Delete "$0"
    StrCmp $3 0 0 directoryError
    StrCmp $1 0 releaseDescriptor
    System::Call '*$1(&i2, &i2, &i2 .r3)'
    StrCmp $3 0 releaseDescriptor
    System::Call 'advapi32::GetAce(p r1, i 0, *p .r3) i.r4'
    StrCmp $4 0 invalidDescriptor
    ; A mandatory label ACE contains a SID with one integrity-level RID.
    IntOp $3 $3 + 8
    System::Call 'advapi32::GetSidSubAuthority(p r3, i 0) p.r4'
    System::Call '*$4(i .r3)'
    IntCmpU $3 8192 releaseDescriptor invalidDescriptor releaseDescriptor

    invalidDescriptor:
      System::Call 'kernel32::LocalFree(p r2)'
    directoryError:
      StrCpy $3 "Setup cannot safely install in this folder. Run Setup from Downloads and use the default installation folder."
      StrCmp $LANGUAGE 2052 0 +2
        StrCpy $3 "当前目录无法安全安装。请从“下载”目录运行安装程序，并使用默认安装位置。"
      MessageBox MB_OK|MB_ICONSTOP "$3" /SD IDOK
      SetErrorLevel 5
      Quit
    releaseDescriptor:
      System::Call 'kernel32::LocalFree(p r2)'
      SetDetailsPrint both
  SectionEnd
!macroend

!endif
