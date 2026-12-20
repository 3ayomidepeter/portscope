!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!ifndef BUILD_UNINSTALLER
  Var PortScopeDesktopChoice
  Var PortScopeDesktopCheckbox
!endif

!macro customInit
  StrCpy $PortScopeDesktopChoice ${BST_CHECKED}
!macroend

!macro customPageAfterChangeDir
  Page custom PortScopeShortcutPage PortScopeShortcutLeave
!macroend

!ifndef BUILD_UNINSTALLER
Function PortScopeShortcutPage
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 24u "Choose whether to create a ${SHORTCUT_NAME} desktop shortcut."
  Pop $0
  ${NSD_CreateCheckbox} 0 32u 100% 14u "Create a desktop shortcut"
  Pop $PortScopeDesktopCheckbox
  ${NSD_SetState} $PortScopeDesktopCheckbox $PortScopeDesktopChoice
  nsDialogs::Show
FunctionEnd

Function PortScopeShortcutLeave
  ${NSD_GetState} $PortScopeDesktopCheckbox $PortScopeDesktopChoice
FunctionEnd
!endif

!macro customInstall
  ${If} $PortScopeDesktopChoice == ${BST_CHECKED}
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$appExe" "" "$appExe" 0
  ${EndIf}
!macroend

!macro customUnInstall
  Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
!macroend
