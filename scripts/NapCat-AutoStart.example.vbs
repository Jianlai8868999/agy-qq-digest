Option Explicit
' NapCatQQ Silent Auto-Start Template (Isolated Profile + 3-Gate WAN Probe + Zombie Self-Heal + Env Sanitizer)
'
' Setup:
'   1. Copy this file to your NapCat root directory (e.g. C:\NapCat\NapCat-AutoStart.vbs)
'      or set NAPCAT_HOME and NAPCAT_TARGET_UIN environment variables.
'   2. Set DEFAULT_UIN below to your dedicated QQ bot account UIN (or pass via NAPCAT_TARGET_UIN).
'   3. Ensure NapCat.Shell\ and QQ\ exist under BASE_DIR (or customize the directory constants below).
'
' Usage:
'   wscript NapCat-AutoStart.vbs                  -> silent launch (immediate, with zombie self-heal)
'   wscript NapCat-AutoStart.vbs /boot            -> silent launch after 3-gate WAN probe (max 900s + 6s settle)
'   wscript NapCat-AutoStart.vbs /restart         -> force stop isolated NapCat instance under BASE_DIR and relaunch
'   cscript //nologo NapCat-AutoStart.vbs /check  -> read-only 3-gate & environment self-check (zero side effects;
'                                                    if ICMP fails while Gate 1+2 pass, reports /boot 3-poll fallback)
'   cscript //nologo NapCat-AutoStart.vbs /toggle -> enable/disable Windows Startup shortcut

Const DEFAULT_UIN = "YOUR_BOT_QQ_UIN"
Const DEFAULT_WEBUI_PORT = 6099
Const ZOMBIE_AGE_SEC = 45
Const STOP_MAX_ROUNDS = 20
Const STOP_POLL_MS = 250

Const BOOT_FAST_INTERVAL_SEC = 3
Const BOOT_SLOW_INTERVAL_SEC = 10
Const BOOT_FAST_PHASE_SEC = 120
Const BOOT_SETTLE_MS = 6000
Const BOOT_MAX_WAIT_SEC = 900
Const ICMP_FALLBACK_STREAK = 3
Const PRELOGIN_KEEP_COUNT = 5

Dim fso, sh, env, wmiCimv2, wmiStdCimv2
Dim UIN, BASE_DIR, SHELL_DIR, QQ_EXE, PROFILE_DIR, QQ_ELECTRON_DATA_DIR, QQ_NT_DATA_DIR, LOG_DIR, WEBUI_CONFIG_PATH, PRELOGIN_LOG_DIR
Dim arg, isBoot, isToggle, isCheck, isRestart, lnkPath, sc, cmd
Dim g1Pass, g2Pass, g2Avail, g3Pass
Dim g1Detail, g2Detail, g3Detail, netReadyReason
Dim webuiPort
Dim stProcCount, stHasQQEX, stMaxAgeSec, stWebuiListening, stWebuiCheckAvail, stIsZombie, stZombieReason

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

UIN = ResolveSetting("NAPCAT_TARGET_UIN", DEFAULT_UIN)
BASE_DIR = ResolveBaseDir()
SHELL_DIR = BASE_DIR & "\NapCat.Shell"
QQ_EXE = BASE_DIR & "\QQ\QQ.exe"
PROFILE_DIR = BASE_DIR & "\Profile"
QQ_ELECTRON_DATA_DIR = PROFILE_DIR & "\AppData\Roaming\QQ"
QQ_NT_DATA_DIR = PROFILE_DIR & "\TencentFiles"
LOG_DIR = SHELL_DIR & "\logs"
WEBUI_CONFIG_PATH = SHELL_DIR & "\config\webui.json"
PRELOGIN_LOG_DIR = QQ_NT_DATA_DIR & "\nt_qq\global\nt_data\Log\log"

isBoot = False
isToggle = False
isCheck = False
isRestart = False
For Each arg In WScript.Arguments
    Select Case LCase(Trim(arg))
        Case "/boot": isBoot = True
        Case "/toggle": isToggle = True
        Case "/check": isCheck = True
        Case "/restart": isRestart = True
    End Select
Next

If isToggle Then
    lnkPath = sh.SpecialFolders("Startup") & "\NapCat-AutoStart.lnk"
    If fso.FileExists(lnkPath) Then
        fso.DeleteFile lnkPath, True
        WScript.Echo "[NapCat] Auto-start DISABLED: removed " & lnkPath
    Else
        Set sc = sh.CreateShortcut(lnkPath)
        sc.TargetPath = sh.ExpandEnvironmentStrings("%SystemRoot%\System32\wscript.exe")
        sc.Arguments = """" & WScript.ScriptFullName & """ /boot"
        sc.WorkingDirectory = BASE_DIR
        If fso.FileExists(QQ_EXE) Then sc.IconLocation = QQ_EXE & ",0"
        sc.Description = "NapCatQQ Silent Auto-Start (" & UIN & ")"
        sc.Save
        WScript.Echo "[NapCat] Auto-start ENABLED: created " & lnkPath
    End If
    WScript.Quit 0
End If

Set wmiCimv2 = GetObject("winmgmts:\\.\root\cimv2")
Set wmiStdCimv2 = ConnectStdCimv2()
webuiPort = ReadWebuiPort()

' Read-only diagnostic mode (/check): zero filesystem writes, zero process actions
If isCheck Then
    Dim chkBins, chkReady, chkLogCount, chkLogBytes, chkPruneable
    InspectNapCatState wmiCimv2, wmiStdCimv2, webuiPort, stProcCount, stHasQQEX, stMaxAgeSec, stWebuiListening, stWebuiCheckAvail, stIsZombie, stZombieReason
    chkBins = (fso.FileExists(SHELL_DIR & "\NapCatWinBootMain.exe") And fso.FileExists(QQ_EXE))
    chkReady = ProbeNetwork(wmiCimv2, wmiStdCimv2, 0)
    InspectPreloginLogs chkLogCount, chkLogBytes, chkPruneable

    WScript.Echo "[NapCat-AutoStart /check] Read-only 3-gate WAN & environment check"
    WScript.Echo "BaseDir: " & BASE_DIR
    WScript.Echo "UIN: " & UIN
    WScript.Echo "NapCatRunning: " & CStr(stProcCount > 0) & " (procs=" & CStr(stProcCount) & ", maxAgeSec=" & CStr(stMaxAgeSec) & ")"
    WScript.Echo "WebUIPort: " & CStr(webuiPort) & " | Listening: " & CStr(stWebuiListening) & " (StdCimv2=" & CStr(stWebuiCheckAvail) & ")"
    WScript.Echo "QQEXDetected: " & CStr(stHasQQEX)
    WScript.Echo "ZombieDetected: " & CStr(stIsZombie) & " | " & stZombieReason
    WScript.Echo "BinariesPresent: " & CStr(chkBins)
    WScript.Echo "Gate1_PhysicalNIC: " & PassFail(g1Pass) & " | " & g1Detail
    WScript.Echo "Gate2_NCSI_Internet: " & PassFail(g2Pass) & " (StdCimv2=" & CStr(g2Avail) & ") | " & g2Detail
    WScript.Echo "Gate3_WAN_ICMP: " & PassFail(g3Pass) & " | " & g3Detail
    WScript.Echo "OverallNetworkReady: " & CStr(chkReady) & " | " & netReadyReason
    WScript.Echo "PreloginLogs: count=" & CStr(chkLogCount) & ", totalMB=" & FormatNumber(chkLogBytes / 1048576, 2) & ", keepNewest=" & CStr(PRELOGIN_KEEP_COUNT) & ", pruneableOnNextLaunch=" & CStr(chkPruneable)

    If chkReady Then
        WScript.Quit 0
    Else
        WScript.Quit 2
    End If
End If

EnsureDir PROFILE_DIR
EnsureDir PROFILE_DIR & "\AppData"
EnsureDir PROFILE_DIR & "\AppData\Roaming"
EnsureDir QQ_ELECTRON_DATA_DIR
EnsureDir PROFILE_DIR & "\AppData\Local"
EnsureDir PROFILE_DIR & "\AppData\Local\Temp"
EnsureDir PROFILE_DIR & "\Documents"
EnsureDir PROFILE_DIR & "\Downloads"
EnsureDir QQ_NT_DATA_DIR
EnsureDir LOG_DIR

If Not fso.FileExists(SHELL_DIR & "\NapCatWinBootMain.exe") Or Not fso.FileExists(QQ_EXE) Then
    WriteAutoLog "Abort launch: missing NapCatWinBootMain.exe or QQ.exe under " & BASE_DIR
    WScript.Quit 1
End If

' 1. Single-instance guard with zombie self-heal strictly scoped to BASE_DIR (never touches system QQ)
InspectNapCatState wmiCimv2, wmiStdCimv2, webuiPort, stProcCount, stHasQQEX, stMaxAgeSec, stWebuiListening, stWebuiCheckAvail, stIsZombie, stZombieReason
If isRestart Then
    If CountNapCatTree(wmiCimv2) > 0 Then
        WriteAutoLog "Restart requested (/restart): stopping isolated NapCat processes under " & BASE_DIR & "\ (procs=" & CStr(stProcCount) & ", webuiListening=" & CStr(stWebuiListening) & ")..."
        StopNapCatTree wmiCimv2, "explicit /restart"
        WScript.Sleep 300
    Else
        WriteAutoLog "Restart requested (/restart): no isolated NapCat processes currently running."
    End If
ElseIf stIsZombie Then
    WriteAutoLog "WARN: Detected zombie NapCat state (" & stZombieReason & "); cleaning up isolated processes under " & BASE_DIR & "\ before relaunch."
    StopNapCatTree wmiCimv2, stZombieReason
    WScript.Sleep 300
ElseIf stProcCount > 0 Then
    WriteAutoLog "Skip launch: isolated NapCat instance under " & BASE_DIR & "\ is already running (procs=" & CStr(stProcCount) & ", webuiListening=" & CStr(stWebuiListening) & ", age=" & CStr(stMaxAgeSec) & "s)."
    WScript.Quit 0
End If

' 2. Boot 3-gate real-WAN readiness loop (/boot): max 900s, 6s settle, NO blind offline launch
If isBoot Then
    Dim waitedSec, netReady, gate12Streak, stepSec
    waitedSec = 0
    netReady = False
    gate12Streak = 0
    WriteAutoLog "Boot mode started: 3-gate real-WAN probe (physical NIC + NCSI Internet + WAN ICMP, max " & BOOT_MAX_WAIT_SEC & "s)..."
    Do
        If ProbeNetwork(wmiCimv2, wmiStdCimv2, gate12Streak) Then
            netReady = True
            Exit Do
        End If
        If g1Pass And g2Pass Then
            gate12Streak = gate12Streak + 1
            If gate12Streak >= ICMP_FALLBACK_STREAK Then
                netReadyReason = "G1(" & g1Detail & ") + G2(" & g2Detail & ") + G3(ICMP-blocked NCSI-steady x" & CStr(gate12Streak) & ")"
                netReady = True
                Exit Do
            End If
        Else
            gate12Streak = 0
        End If

        If waitedSec >= BOOT_MAX_WAIT_SEC Then Exit Do

        If waitedSec < BOOT_FAST_PHASE_SEC Then
            stepSec = BOOT_FAST_INTERVAL_SEC
        Else
            stepSec = BOOT_SLOW_INTERVAL_SEC
        End If
        WScript.Sleep stepSec * 1000
        waitedSec = waitedSec + stepSec

        InspectNapCatState wmiCimv2, wmiStdCimv2, webuiPort, stProcCount, stHasQQEX, stMaxAgeSec, stWebuiListening, stWebuiCheckAvail, stIsZombie, stZombieReason
        If stIsZombie Then
            WriteAutoLog "WARN: Detected zombie NapCat state during boot wait (" & stZombieReason & "); terminating."
            StopNapCatTree wmiCimv2, "boot-wait zombie cleanup"
        ElseIf stProcCount > 0 Then
            WriteAutoLog "Skip launch during boot wait: isolated NapCat instance already started."
            WScript.Quit 0
        End If
    Loop

    If netReady Then
        WriteAutoLog "Network ready (~" & waitedSec & "s via " & netReadyReason & "); settling " & CStr(BOOT_SETTLE_MS \ 1000) & "s before launching NapCat."
        WScript.Sleep BOOT_SETTLE_MS
    Else
        WriteAutoLog "WARN: Boot 3-gate WAN probe timed out after " & waitedSec & "s; skipping launch to avoid burning quick-login offline."
        WScript.Quit 0
    End If
End If

' 3. Re-check single-instance guard right before launch
InspectNapCatState wmiCimv2, wmiStdCimv2, webuiPort, stProcCount, stHasQQEX, stMaxAgeSec, stWebuiListening, stWebuiCheckAvail, stIsZombie, stZombieReason
If stIsZombie Then
    WriteAutoLog "WARN: Detected zombie NapCat state right before launch (" & stZombieReason & "); cleaning up."
    StopNapCatTree wmiCimv2, stZombieReason
    WScript.Sleep 300
ElseIf stProcCount > 0 Then
    WriteAutoLog "Skip launch: isolated NapCat instance already running."
    WScript.Quit 0
End If

' 4. Prune old prelogin-log_*.qqxlog safely before launch (keep newest 5, skip locked files)
PrunePreloginLogs

' 5. Sanitize inherited env vars, inject isolated sandbox + NapCat env vars, and launch detached via WMI
sh.CurrentDirectory = SHELL_DIR
Set env = sh.Environment("PROCESS")
SanitizeLaunchEnvironment env
env("USERPROFILE") = PROFILE_DIR
env("APPDATA") = PROFILE_DIR & "\AppData\Roaming"
env("LOCALAPPDATA") = PROFILE_DIR & "\AppData\Local"
env("NAPCAT_WORKDIR") = SHELL_DIR
env("NAPCAT_QQ_DATA_DIR") = QQ_NT_DATA_DIR
If IsNumeric(UIN) And Len(UIN) >= 5 Then
    env("NAPCAT_QUICK_ACCOUNT") = UIN
End If
env("NAPCAT_PATCH_PACKAGE") = SHELL_DIR & "\qqnt.json"
env("NAPCAT_LOAD_PATH") = SHELL_DIR & "\loadNapCat.js"
env("NAPCAT_INJECT_PATH") = SHELL_DIR & "\NapCatWinBootHook.dll"
env("NAPCAT_LAUNCHER_PATH") = SHELL_DIR & "\NapCatWinBootMain.exe"
env("NAPCAT_MAIN_PATH") = SHELL_DIR & "\napcat.mjs"

cmd = """" & SHELL_DIR & "\NapCatWinBootMain.exe"" """ & QQ_EXE & """ """ & SHELL_DIR & "\NapCatWinBootHook.dll"""
If IsNumeric(UIN) And Len(UIN) >= 5 Then
    cmd = cmd & " -q " & UIN
End If

Dim launchedPid
launchedPid = LaunchDetachedViaWmi(wmiCimv2, cmd, SHELL_DIR, env)
If launchedPid > 0 Then
    WriteAutoLog "Launching isolated NapCat via WMI (PID=" & CStr(launchedPid) & ", webuiPort=" & CStr(webuiPort) & ")"
Else
    WriteAutoLog "Launching isolated NapCat via WScript.Shell (webuiPort=" & CStr(webuiPort) & ")"
    sh.Run cmd, 0, False
End If
WScript.Quit 0

Function ResolveSetting(envVarName, fallbackVal)
    Dim raw
    raw = Trim(sh.Environment("PROCESS")(envVarName))
    If Len(raw) = 0 Then raw = Trim(sh.Environment("USER")(envVarName))
    If Len(raw) > 0 Then
        ResolveSetting = raw
    Else
        ResolveSetting = fallbackVal
    End If
End Function

Function ResolveBaseDir()
    Dim fromEnv, scriptParent
    fromEnv = ResolveSetting("NAPCAT_HOME", "")
    If Len(fromEnv) > 0 Then
        ResolveBaseDir = fromEnv
        Exit Function
    End If
    scriptParent = fso.GetParentFolderName(WScript.ScriptFullName)
    If fso.FolderExists(scriptParent & "\NapCat.Shell") Then
        ResolveBaseDir = scriptParent
    Else
        ResolveBaseDir = "C:\NapCat"
    End If
End Function

Function PassFail(flag)
    If flag Then
        PassFail = "PASS"
    Else
        PassFail = "FAIL"
    End If
End Function

Function ConnectStdCimv2()
    On Error Resume Next
    Set ConnectStdCimv2 = GetObject("winmgmts:\\.\root\StandardCimv2")
    If Err.Number <> 0 Then
        Err.Clear
        Set ConnectStdCimv2 = Nothing
    End If
    On Error GoTo 0
End Function

Sub EnsureDir(pathStr)
    Dim parentPath
    If Len(pathStr) = 0 Then Exit Sub
    If fso.FolderExists(pathStr) Then Exit Sub
    parentPath = fso.GetParentFolderName(pathStr)
    If Len(parentPath) > 0 And Not fso.FolderExists(parentPath) Then
        EnsureDir parentPath
    End If
    On Error Resume Next
    fso.CreateFolder pathStr
    On Error GoTo 0
End Sub

Function ReadWebuiPort()
    Dim stream, content, re, matches, pVal
    ReadWebuiPort = DEFAULT_WEBUI_PORT
    On Error Resume Next
    If Not fso.FileExists(WEBUI_CONFIG_PATH) Then Exit Function
    Set stream = fso.OpenTextFile(WEBUI_CONFIG_PATH, 1, False)
    If Err.Number <> 0 Then
        Err.Clear
        On Error GoTo 0
        Exit Function
    End If
    content = stream.ReadAll()
    stream.Close
    Set re = New RegExp
    re.Pattern = """port""\s*:\s*(\d+)"
    re.IgnoreCase = True
    re.Global = False
    Set matches = re.Execute(content)
    If matches.Count > 0 Then
        pVal = CLng(matches(0).SubMatches(0))
        If pVal >= 1 And pVal <= 65535 Then
            ReadWebuiPort = pVal
        End If
    End If
    On Error GoTo 0
End Function

Function IsNapCatProcessPath(exePath)
    Dim prefix, lp
    IsNapCatProcessPath = False
    If IsNull(exePath) Then Exit Function
    lp = LCase(Trim(CStr(exePath)))
    If Len(lp) = 0 Then Exit Function
    prefix = LCase(BASE_DIR & "\")
    If Left(lp, Len(prefix)) <> prefix Then Exit Function
    If InStr(lp, "tencent\qqnt") > 0 Then Exit Function
    IsNapCatProcessPath = True
End Function

Function IsTcpPortListening(stdCimv2Svc, portNum, ByRef outCheckAvail)
    Dim conns, c
    IsTcpPortListening = False
    outCheckAvail = False
    If stdCimv2Svc Is Nothing Then Exit Function
    On Error Resume Next
    Set conns = stdCimv2Svc.ExecQuery("SELECT LocalPort, State FROM MSFT_NetTCPConnection WHERE LocalPort = " & CStr(portNum) & " AND State = 2")
    If Err.Number <> 0 Then
        Err.Clear
        On Error GoTo 0
        Exit Function
    End If
    outCheckAvail = True
    For Each c In conns
        IsTcpPortListening = True
        Exit For
    Next
    On Error GoTo 0
End Function

Sub InspectNapCatState(cimv2Svc, stdCimv2Svc, targetPort, ByRef outProcCount, ByRef outHasQQEX, ByRef outMaxAgeSec, ByRef outWebuiListening, ByRef outWebuiCheckAvail, ByRef outIsZombie, ByRef outReason)
    Dim procs, p, dt, ageSec
    outProcCount = 0
    outHasQQEX = False
    outMaxAgeSec = 0
    outWebuiListening = False
    outWebuiCheckAvail = False
    outIsZombie = False
    outReason = "none"

    On Error Resume Next
    Set dt = CreateObject("WbemScripting.SWbemDateTime")
    Set procs = cimv2Svc.ExecQuery("SELECT ProcessId, Name, ExecutablePath, CreationDate FROM Win32_Process WHERE Name='QQ.exe' OR Name='NapCatWinBootMain.exe' OR Name='QQEX.exe'")
    If Err.Number = 0 Then
        For Each p In procs
            If IsNapCatProcessPath(p.ExecutablePath) Then
                outProcCount = outProcCount + 1
                If LCase(Trim(CStr(p.Name))) = "qqex.exe" Then
                    outHasQQEX = True
                End If
                If (Not dt Is Nothing) And (Not IsNull(p.CreationDate)) Then
                    dt.Value = p.CreationDate
                    If Err.Number = 0 Then
                        ageSec = DateDiff("s", dt.GetVarDate(), Now)
                        If ageSec < 0 Then ageSec = 0
                        If ageSec > outMaxAgeSec Then outMaxAgeSec = ageSec
                    Else
                        Err.Clear
                    End If
                End If
            End If
        Next
    Else
        Err.Clear
    End If
    On Error GoTo 0

    outWebuiListening = IsTcpPortListening(stdCimv2Svc, targetPort, outWebuiCheckAvail)

    If outHasQQEX Then
        outIsZombie = True
        outReason = "detected vanilla QQEX.exe under " & BASE_DIR & "\"
    ElseIf outProcCount > 0 And outWebuiCheckAvail And (Not outWebuiListening) And outMaxAgeSec >= ZOMBIE_AGE_SEC Then
        outIsZombie = True
        outReason = "WebUI :" & CStr(targetPort) & " offline after " & CStr(outMaxAgeSec) & "s"
    ElseIf outProcCount > 0 Then
        outReason = "healthy-or-booting(webuiListening=" & CStr(outWebuiListening) & ", age=" & CStr(outMaxAgeSec) & "s)"
    End If
End Sub

Function CountNapCatTree(cimv2Svc)
    Dim procs, p, cnt
    cnt = 0
    On Error Resume Next
    Set procs = cimv2Svc.ExecQuery("SELECT Name, ExecutablePath FROM Win32_Process WHERE Name='NapCatWinBootMain.exe' OR Name='QQ.exe' OR Name='QQEX.exe' OR Name='crashpad_handler.exe' OR Name='CompatibilityCheck.exe'")
    If Err.Number = 0 Then
        For Each p In procs
            If IsNapCatProcessPath(p.ExecutablePath) Then cnt = cnt + 1
        Next
    Else
        Err.Clear
    End If
    On Error GoTo 0
    CountNapCatTree = cnt
End Function

Sub StopNapCatTree(cimv2Svc, reasonLabel)
    Dim roundIdx, procs, p, aliveCount, killedCount, zeroStreak, retCode
    killedCount = 0
    zeroStreak = 0
    For roundIdx = 1 To STOP_MAX_ROUNDS
        aliveCount = 0
        On Error Resume Next
        Set procs = cimv2Svc.ExecQuery("SELECT ProcessId, Name, ExecutablePath FROM Win32_Process WHERE Name='NapCatWinBootMain.exe' OR Name='QQ.exe' OR Name='QQEX.exe' OR Name='crashpad_handler.exe' OR Name='CompatibilityCheck.exe'")
        If Err.Number = 0 Then
            For Each p In procs
                If IsNapCatProcessPath(p.ExecutablePath) Then
                    aliveCount = aliveCount + 1
                    retCode = p.Terminate(0)
                    If Err.Number = 0 Then
                        killedCount = killedCount + 1
                    Else
                        Err.Clear
                    End If
                End If
            Next
        Else
            Err.Clear
        End If
        On Error GoTo 0

        If aliveCount = 0 Then
            zeroStreak = zeroStreak + 1
            If zeroStreak >= 2 Then Exit For
        Else
            zeroStreak = 0
        End If
        WScript.Sleep STOP_POLL_MS
    Next
    WriteAutoLog "Stopped isolated NapCat tree under " & BASE_DIR & "\ (reason=" & reasonLabel & ", terminateCalls=" & CStr(killedCount) & ")."
End Sub

Sub SanitizeLaunchEnvironment(procEnv)
    Dim fixedKeys, toRemove, entry, eqPos, k, uk, removedList, fk
    Set toRemove = CreateObject("Scripting.Dictionary")
    toRemove.CompareMode = 1

    fixedKeys = Array( _
        "ELECTRON_RUN_AS_NODE", _
        "NAPCAT_FORCE_NODE_PROCESS", _
        "NAPCAT_WORKER_PROCESS", _
        "NAPCAT_DISABLE_MULTI_PROCESS", _
        "NAPCAT_DISABLE_MULTIPROCESSING", _
        "NODE_OPTIONS" _
    )

    On Error Resume Next
    For Each entry In procEnv
        eqPos = InStr(entry, "=")
        If eqPos > 1 Then
            k = Trim(Left(entry, eqPos - 1))
            uk = UCase(k)
            If Left(uk, 12) = "ANTIGRAVITY_" Or Left(uk, 9) = "ELECTRON_" Then
                toRemove(k) = True
            Else
                For Each fk In fixedKeys
                    If uk = fk Then
                        toRemove(k) = True
                        Exit For
                    End If
                Next
            End If
        End If
    Next

    removedList = ""
    For Each k In toRemove.Keys
        procEnv.Remove k
        If Err.Number <> 0 Then Err.Clear
        If Len(removedList) > 0 Then removedList = removedList & ", "
        removedList = removedList & k
    Next
    On Error GoTo 0

    If Len(removedList) > 0 Then
        WriteAutoLog "Sanitized inherited env vars before launch: " & removedList
    End If
End Sub

Function LaunchDetachedViaWmi(cimv2Svc, cmdLine, workDir, procEnv)
    Dim envDict, entry, eqPos, k, envArr(), idx, startupCfg, procClass, retCode, newPid
    LaunchDetachedViaWmi = 0
    On Error Resume Next
    If cimv2Svc Is Nothing Then Exit Function

    Set envDict = CreateObject("Scripting.Dictionary")
    envDict.CompareMode = 1
    For Each entry In procEnv
        eqPos = InStr(entry, "=")
        If eqPos > 1 Then
            k = Left(entry, eqPos - 1)
            envDict(k) = entry
        End If
    Next
    If envDict.Count = 0 Then Exit Function

    ReDim envArr(envDict.Count - 1)
    idx = 0
    For Each k In envDict.Keys
        envArr(idx) = envDict(k)
        idx = idx + 1
    Next

    Set startupCfg = cimv2Svc.Get("Win32_ProcessStartup").SpawnInstance_
    startupCfg.ShowWindow = 0
    startupCfg.EnvironmentVariables = envArr
    Set procClass = cimv2Svc.Get("Win32_Process")
    newPid = 0
    retCode = procClass.Create(cmdLine, workDir, startupCfg, newPid)
    If Err.Number = 0 And retCode = 0 And CLng(newPid) > 0 Then
        LaunchDetachedViaWmi = CLng(newPid)
    Else
        Err.Clear
    End If
    On Error GoTo 0
End Function

Function ProbeNetwork(cimv2Svc, stdCimv2Svc, currentStreak)
    Dim physDict
    ProbeNetwork = False
    g1Pass = False
    g2Pass = False
    g2Avail = False
    g3Pass = False
    g1Detail = "none"
    g2Detail = "not-checked"
    g3Detail = "not-checked"
    netReadyReason = "not-ready"

    Set physDict = CollectPhysicalAdapters(cimv2Svc)
    If physDict.Count > 0 Then g1Pass = True
    If Not g1Pass Then
        netReadyReason = "blocked-at-gate1(" & g1Detail & ")"
        Exit Function
    End If

    g2Pass = CheckNcsiInternetOnPhysical(stdCimv2Svc, physDict)
    If g2Avail And Not g2Pass Then
        netReadyReason = "blocked-at-gate2(" & g2Detail & ")"
        Exit Function
    End If

    g3Pass = CheckWanIcmp(cimv2Svc)
    If g3Pass Then
        ProbeNetwork = True
        netReadyReason = "G1(" & g1Detail & ") + G2(" & g2Detail & ") + G3(" & g3Detail & ")"
    ElseIf g2Avail And g2Pass Then
        If currentStreak + 1 >= ICMP_FALLBACK_STREAK Then
            ProbeNetwork = True
            netReadyReason = "G1(" & g1Detail & ") + G2(" & g2Detail & ") + G3(ICMP-blocked NCSI-steady)"
        Else
            netReadyReason = "Gate1+Gate2 PASS (" & g3Detail & "; /boot allows after " & CStr(ICMP_FALLBACK_STREAK) & " steady polls)"
        End If
    Else
        netReadyReason = "blocked-at-gate3(" & g3Detail & ")"
    End If
End Function

Function CollectPhysicalAdapters(wmiSvc)
    Dim dict, nics, nic, descStr, svcStr, idxKey
    Dim gws, ips, gw, ip, gwStr, ipStr, matchedGw, matchedIp
    Dim skippedVirtual
    Set dict = CreateObject("Scripting.Dictionary")
    skippedVirtual = 0
    g1Detail = "no physical IPv4+gateway adapter"

    On Error Resume Next
    Set nics = wmiSvc.ExecQuery("SELECT InterfaceIndex, Description, ServiceName, IPEnabled, IPAddress, DefaultIPGateway FROM Win32_NetworkAdapterConfiguration WHERE IPEnabled = True")
    If Err.Number <> 0 Then
        g1Detail = "WMI query error: " & Err.Description
        Err.Clear
        On Error GoTo 0
        Set CollectPhysicalAdapters = dict
        Exit Function
    End If

    For Each nic In nics
        descStr = ""
        svcStr = ""
        If Not IsNull(nic.Description) Then descStr = Trim(CStr(nic.Description))
        If Not IsNull(nic.ServiceName) Then svcStr = Trim(CStr(nic.ServiceName))

        If IsVirtualOrTunnelAdapter(descStr, svcStr, "") Then
            skippedVirtual = skippedVirtual + 1
        Else
            matchedGw = ""
            matchedIp = ""
            gws = nic.DefaultIPGateway
            If Err.Number = 0 And Not IsNull(gws) And IsArray(gws) Then
                For Each gw In gws
                    If Not IsNull(gw) Then
                        gwStr = Trim(CStr(gw))
                        If IsValidPhysicalRoutableIPv4(gwStr) Then
                            matchedGw = gwStr
                            Exit For
                        End If
                    End If
                Next
            Else
                Err.Clear
            End If

            If Len(matchedGw) > 0 Then
                ips = nic.IPAddress
                If Err.Number = 0 And Not IsNull(ips) And IsArray(ips) Then
                    For Each ip In ips
                        If Not IsNull(ip) Then
                            ipStr = Trim(CStr(ip))
                            If IsValidPhysicalRoutableIPv4(ipStr) Then
                                matchedIp = ipStr
                                Exit For
                            End If
                        End If
                    Next
                Else
                    Err.Clear
                End If
            End If

            If Len(matchedGw) > 0 And Len(matchedIp) > 0 And Not IsNull(nic.InterfaceIndex) Then
                idxKey = CStr(CLng(nic.InterfaceIndex))
                dict(idxKey) = "if=" & idxKey & " " & matchedIp & "->" & matchedGw & " [" & descStr & "]"
                If dict.Count = 1 Then g1Detail = dict(idxKey)
            End If
        End If
    Next
    On Error GoTo 0

    If dict.Count = 0 And skippedVirtual > 0 Then
        g1Detail = "only virtual/TUN adapters active (excluded=" & CStr(skippedVirtual) & ")"
    ElseIf dict.Count > 0 And skippedVirtual > 0 Then
        g1Detail = g1Detail & " (excludedVirtual=" & CStr(skippedVirtual) & ")"
    End If

    Set CollectPhysicalAdapters = dict
End Function

Function CheckNcsiInternetOnPhysical(stdCimv2Svc, physDict)
    Dim profs, prof, idxKey, aliasStr, connVal, seenSummary
    CheckNcsiInternetOnPhysical = False
    g2Avail = False
    g2Detail = "root\StandardCimv2 unavailable (fallback to G1+G3)"
    seenSummary = ""

    If stdCimv2Svc Is Nothing Then Exit Function

    On Error Resume Next
    Set profs = stdCimv2Svc.ExecQuery("SELECT InterfaceIndex, InterfaceAlias, IPv4Connectivity FROM MSFT_NetConnectionProfile")
    If Err.Number <> 0 Then
        g2Detail = "MSFT_NetConnectionProfile query error: " & Err.Description
        Err.Clear
        On Error GoTo 0
        Exit Function
    End If

    g2Avail = True
    For Each prof In profs
        If Not IsNull(prof.InterfaceIndex) Then
            idxKey = CStr(CLng(prof.InterfaceIndex))
            aliasStr = ""
            If Not IsNull(prof.InterfaceAlias) Then aliasStr = Trim(CStr(prof.InterfaceAlias))
            connVal = -1
            If Not IsNull(prof.IPv4Connectivity) Then connVal = CLng(prof.IPv4Connectivity)

            If physDict.Exists(idxKey) And Not IsVirtualOrTunnelAdapter("", "", aliasStr) Then
                If Len(seenSummary) > 0 Then seenSummary = seenSummary & "; "
                seenSummary = seenSummary & "if=" & idxKey & "(" & aliasStr & "):IPv4Conn=" & CStr(connVal)
                If connVal = 4 Then
                    CheckNcsiInternetOnPhysical = True
                    g2Detail = "if=" & idxKey & "(" & aliasStr & "):IPv4Connectivity=4(Internet)"
                    On Error GoTo 0
                    Exit Function
                End If
            End If
        End If
    Next
    On Error GoTo 0

    If Len(seenSummary) > 0 Then
        g2Detail = "no physical Internet yet [" & seenSummary & "]"
    Else
        g2Detail = "no matching physical NetConnectionProfile"
    End If
End Function

Function CheckWanIcmp(wmiSvc)
    Dim rttMs, replyIp
    CheckWanIcmp = False
    g3Detail = "ICMP unreachable (119.29.29.29, 223.5.5.5)"

    If PingRealIPv4(wmiSvc, "119.29.29.29", rttMs, replyIp) Then
        CheckWanIcmp = True
        g3Detail = "ICMP(119.29.29.29 reply=" & replyIp & " rtt=" & CStr(rttMs) & "ms)"
        Exit Function
    End If
    If PingRealIPv4(wmiSvc, "223.5.5.5", rttMs, replyIp) Then
        CheckWanIcmp = True
        g3Detail = "ICMP(223.5.5.5 reply=" & replyIp & " rtt=" & CStr(rttMs) & "ms)"
        Exit Function
    End If
End Function

Function PingRealIPv4(wmiSvc, targetIp, ByRef outRttMs, ByRef outReplyIp)
    Dim items, item, protoAddr
    PingRealIPv4 = False
    outRttMs = -1
    outReplyIp = ""
    On Error Resume Next
    Set items = wmiSvc.ExecQuery("SELECT StatusCode, ProtocolAddress, ResponseTime FROM Win32_PingStatus WHERE Address='" & targetIp & "' AND Timeout=2000")
    For Each item In items
        If Not IsNull(item.StatusCode) Then
            If CLng(item.StatusCode) = 0 Then
                protoAddr = targetIp
                If Not IsNull(item.ProtocolAddress) Then
                    If Len(Trim(CStr(item.ProtocolAddress))) > 0 Then protoAddr = Trim(CStr(item.ProtocolAddress))
                End If
                If IsValidPhysicalRoutableIPv4(protoAddr) Then
                    outReplyIp = protoAddr
                    If Not IsNull(item.ResponseTime) Then outRttMs = CLng(item.ResponseTime)
                    PingRealIPv4 = True
                    Exit For
                End If
            End If
        End If
    Next
    On Error GoTo 0
End Function

Function IsVirtualOrTunnelAdapter(descStr, svcStr, aliasStr)
    Dim combined, keywords, kw
    IsVirtualOrTunnelAdapter = False
    combined = LCase(" " & descStr & " | " & svcStr & " | " & aliasStr & " ")
    keywords = Array( _
        "meta tunnel", "wintun", "mihomo", "clash", "flclash", "sing-box", _
        "tap-windows", "tap-win", "tap0901", "wireguard", "tailscale", "zerotier", _
        "vethernet", "hyper-v", "vmware", "virtualbox", "vbox", "loopback", _
        "npcap", "openvpn", "sangfor", "easyconnect", "bluetooth", _
        "teredo", "isatap", "6to4", "wan miniport", "tunnel" _
    )
    For Each kw In keywords
        If InStr(combined, kw) > 0 Then
            IsVirtualOrTunnelAdapter = True
            Exit Function
        End If
    Next
End Function

Function IsValidPhysicalRoutableIPv4(ipStr)
    Dim parts, i, o0, o1, n
    IsValidPhysicalRoutableIPv4 = False
    If Len(ipStr) < 7 Or Len(ipStr) > 15 Then Exit Function
    If InStr(ipStr, ":") > 0 Then Exit Function
    parts = Split(ipStr, ".")
    If UBound(parts) <> 3 Then Exit Function
    For i = 0 To 3
        If Len(parts(i)) = 0 Or Not IsNumeric(parts(i)) Then Exit Function
        n = CLng(parts(i))
        If n < 0 Or n > 255 Then Exit Function
    Next
    o0 = CLng(parts(0))
    o1 = CLng(parts(1))
    If o0 = 0 Or o0 = 127 Or o0 >= 224 Then Exit Function
    If o0 = 169 And o1 = 254 Then Exit Function
    If o0 = 198 And (o1 = 18 Or o1 = 19) Then Exit Function
    IsValidPhysicalRoutableIPv4 = True
End Function

Sub InspectPreloginLogs(ByRef outCount, ByRef outBytes, ByRef outPruneable)
    Dim folder, f, lname
    outCount = 0
    outBytes = 0
    outPruneable = 0
    If Not fso.FolderExists(PRELOGIN_LOG_DIR) Then Exit Sub
    On Error Resume Next
    Set folder = fso.GetFolder(PRELOGIN_LOG_DIR)
    For Each f In folder.Files
        lname = LCase(f.Name)
        If Left(lname, 13) = "prelogin-log_" And Right(lname, 7) = ".qqxlog" Then
            outCount = outCount + 1
            outBytes = outBytes + CDbl(f.Size)
        End If
    Next
    On Error GoTo 0
    If outCount > PRELOGIN_KEEP_COUNT Then
        outPruneable = outCount - PRELOGIN_KEEP_COUNT
    End If
End Sub

Sub PrunePreloginLogs()
    Dim folder, f, lname, count, i, j
    Dim paths(), mtimes(), sizes()
    Dim tmpPath, tmpMtime, tmpSize
    Dim deletedCount, skippedLocked, deletedBytes

    If Not fso.FolderExists(PRELOGIN_LOG_DIR) Then Exit Sub

    count = 0
    On Error Resume Next
    Set folder = fso.GetFolder(PRELOGIN_LOG_DIR)
    For Each f In folder.Files
        lname = LCase(f.Name)
        If Left(lname, 13) = "prelogin-log_" And Right(lname, 7) = ".qqxlog" Then
            ReDim Preserve paths(count)
            ReDim Preserve mtimes(count)
            ReDim Preserve sizes(count)
            paths(count) = f.Path
            mtimes(count) = CDbl(f.DateLastModified)
            sizes(count) = CDbl(f.Size)
            count = count + 1
        End If
    Next
    On Error GoTo 0

    If count <= PRELOGIN_KEEP_COUNT Then Exit Sub

    For i = 0 To count - 2
        For j = i + 1 To count - 1
            If mtimes(j) > mtimes(i) Then
                tmpPath = paths(i): paths(i) = paths(j): paths(j) = tmpPath
                tmpMtime = mtimes(i): mtimes(i) = mtimes(j): mtimes(j) = tmpMtime
                tmpSize = sizes(i): sizes(i) = sizes(j): sizes(j) = tmpSize
            End If
        Next
    Next

    deletedCount = 0
    skippedLocked = 0
    deletedBytes = 0
    For i = PRELOGIN_KEEP_COUNT To count - 1
        On Error Resume Next
        fso.DeleteFile paths(i), True
        If Err.Number = 0 Then
            deletedCount = deletedCount + 1
            deletedBytes = deletedBytes + sizes(i)
        Else
            skippedLocked = skippedLocked + 1
            Err.Clear
        End If
        On Error GoTo 0
    Next

    If deletedCount > 0 Then
        WriteAutoLog "Pruned " & CStr(deletedCount) & " old prelogin-log_*.qqxlog (" & FormatNumber(deletedBytes / 1048576, 2) & " MB; kept newest " & CStr(PRELOGIN_KEEP_COUNT) & ", skippedLocked=" & CStr(skippedLocked) & ")."
    End If
End Sub

Sub WriteAutoLog(msg)
    Dim logFile, f, prevPath, ts, stream
    On Error Resume Next
    logFile = LOG_DIR & "\autostart.log"
    If fso.FileExists(logFile) Then
        Set f = fso.GetFile(logFile)
        If f.Size > 1048576 Then
            prevPath = LOG_DIR & "\autostart.prev.log"
            If fso.FileExists(prevPath) Then fso.DeleteFile prevPath, True
            fso.MoveFile logFile, prevPath
        End If
    End If
    ts = Year(Now) & "-" & Right("0" & Month(Now), 2) & "-" & Right("0" & Day(Now), 2) & " " & _
         Right("0" & Hour(Now), 2) & ":" & Right("0" & Minute(Now), 2) & ":" & Right("0" & Second(Now), 2)
    Set stream = fso.OpenTextFile(logFile, 8, True, 0)
    stream.WriteLine "[" & ts & "] " & msg
    stream.Close
    On Error GoTo 0
End Sub
