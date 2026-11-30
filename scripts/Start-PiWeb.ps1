param(
    [string]$InstallRoot = (Split-Path -Parent $PSScriptRoot),
    [ValidateRange(1024, 65535)][int]$Port = 30141,
    [string]$NodePath,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$InstallRoot = [System.IO.Path]::GetFullPath($InstallRoot)
$piWebUrl = "http://127.0.0.1:$Port"
$piWebLogDir = Join-Path $InstallRoot 'agent\pi-web-logs'
$piWebEntry = Join-Path $InstallRoot 'bin\pi-web-launch.cjs'
if (-not $NodePath) { $NodePath = Join-Path $InstallRoot 'node\node.exe' }
# The port identifies the local service, even when two installations launch it.
$piWebMutex = [System.Threading.Mutex]::new($false, "Local\PiWeb-Desktop-$Port")
$piWebOwnsMutex = $false
$piWebProgress = [hashtable]::Synchronized(@{ Stage = 'Prepare'; Done = $false })
$piWebClock = [Diagnostics.Stopwatch]::StartNew()
$piWebProgressRunspace = $null
$piWebProgressShell = $null
$piWebProgressAsync = $null

function Start-PiWebProgress {
    # A separate STA runspace keeps the window responsive during HTTP probes and mutex waits.
    $script:piWebProgressRunspace = [runspacefactory]::CreateRunspace()
    $piWebProgressRunspace.ApartmentState = 'STA'
    $piWebProgressRunspace.ThreadOptions = 'ReuseThread'
    $piWebProgressRunspace.Open()
    $script:piWebProgressShell = [powershell]::Create()
    $piWebProgressShell.Runspace = $piWebProgressRunspace
    $null = $piWebProgressShell.AddScript({
        param($progress, $clock)
        $ErrorActionPreference = 'Stop'
        if ($progress.Done) { return }
        Add-Type -AssemblyName PresentationFramework
        [xml]$layout = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Pi Web 启动进度" WindowStartupLocation="CenterScreen" ResizeMode="NoResize"
        Width="390" SizeToContent="Height" FontSize="14">
    <StackPanel Margin="24">
        <TextBlock Text="正在打开 Pi Web" FontSize="20" FontWeight="SemiBold"/>
        <TextBlock x:Name="Stage" Margin="0,12,0,8" TextWrapping="Wrap"/>
        <ProgressBar x:Name="Milestones" Height="8" Maximum="4" AutomationProperties.Name="启动阶段进度"/>
        <TextBlock x:Name="Details" Margin="0,8,0,0"/>
        <TextBlock Text="关闭此窗口不会中断启动。" Margin="0,14,0,0" FontSize="12"/>
    </StackPanel>
</Window>
'@
        $window = [Windows.Markup.XamlReader]::Load([System.Xml.XmlNodeReader]::new($layout))
        $stage = $window.FindName('Stage')
        $bar = $window.FindName('Milestones')
        $details = $window.FindName('Details')
        # Values count milestones reached; the timer only refreshes the UI and elapsed time.
        $stages = @{
            Prepare         = @(0, '准备启动环境…')
            WaitForLaunch   = @(1, '等待另一个 Pi Web 启动完成…')
            CheckService    = @(1, '检查本地 Pi Web 服务…')
            WaitForListener = @(2, '服务进程已启动，等待端口开始监听…')
            CheckHome       = @(3, '端口已监听，正在确认 Pi Web 首页可用…')
            Ready           = @(4, 'Pi Web 首页已就绪，正在打开浏览器…')
        }
        $render = {
            $step = $stages[$progress.Stage]
            $stage.Text = $step[1]
            $bar.Value = $step[0]
            $details.Text = '进度 {0}/{1} 个阶段 · 已等待 {2} 秒' -f $step[0], $bar.Maximum, [math]::Floor($clock.Elapsed.TotalSeconds)
        }
        $timer = [Windows.Threading.DispatcherTimer]::new()
        $timer.Interval = [TimeSpan]::FromMilliseconds(100)
        $timer.Add_Tick({
            if ($progress.Done) { $window.Close() }
            else { & $render }
        })
        # A warm launch may already be finished by the time WPF finishes loading.
        if ($progress.Done) { return }
        & $render
        $timer.Start()
        try { $null = $window.ShowDialog() }
        finally { $timer.Stop() }
    }).AddArgument($piWebProgress).AddArgument($piWebClock)
    $script:piWebProgressAsync = $piWebProgressShell.BeginInvoke()
}

function Stop-PiWebProgress {
    $piWebProgress.Done = $true
    if ($piWebProgressShell) {
        try {
            if ($piWebProgressAsync) { $null = $piWebProgressShell.EndInvoke($piWebProgressAsync) }
        } catch {
            Write-Verbose "Pi Web startup window unavailable: $($_.Exception.Message)"
        } finally {
            $piWebProgressShell.Dispose()
        }
    }
    if ($piWebProgressRunspace) { $piWebProgressRunspace.Dispose() }
}

function Test-PiWebListening {
    # Read the local TCP table directly: no connection timeout or CIM startup.
    $piListeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    return $piListeners.Port -contains $Port
}

function Test-PiWebReady {
    try {
        $piResponse = Invoke-WebRequest -Uri $piWebUrl -UseBasicParsing -TimeoutSec 2
        return $piResponse.StatusCode -eq 200 -and $piResponse.Content -match '<title>Pi Web</title>'
    } catch {
        return $false
    }
}

$piWebMessage = $null
try {
    if (-not $NoBrowser -and [Environment]::UserInteractive) {
        try { Start-PiWebProgress }
        catch { Write-Verbose "Pi Web startup window unavailable: $($_.Exception.Message)" }
    }
    . (Join-Path $InstallRoot 'bin\PiWeb-Environment.ps1')
    try {
        $piWebOwnsMutex = $piWebMutex.WaitOne(0)
        if (-not $piWebOwnsMutex) {
            $piWebProgress.Stage = 'WaitForLaunch'
            $piWebOwnsMutex = $piWebMutex.WaitOne(55000)
        }
    } catch [System.Threading.AbandonedMutexException] {
        $piWebOwnsMutex = $true
    }
    if (-not $piWebOwnsMutex) { throw 'Another Pi Web startup is still in progress. Try again shortly.' }

    $piWebProgress.Stage = 'CheckService'
    if (Test-PiWebListening) {
        $piWebProgress.Stage = 'CheckHome'
        if (-not (Test-PiWebReady)) { throw "Port $Port is already in use and Pi Web is not responding. Check the service before restarting." }
    } else {
        if (-not (Test-Path -LiteralPath $piWebEntry)) { throw "Pi Web launcher is not installed: $piWebEntry" }

        New-Item -ItemType Directory -Path $piWebLogDir -Force | Out-Null
        $piWebProcess = Start-Process -FilePath $NodePath `
            -ArgumentList @("`"$piWebEntry`"", '--hostname', '127.0.0.1', '--port', "$Port", '--no-open') `
            -WorkingDirectory $InstallRoot -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput (Join-Path $piWebLogDir 'stdout.log') `
            -RedirectStandardError (Join-Path $piWebLogDir 'stderr.log')

        $piWebProgress.Stage = 'WaitForListener'
        $piWebDeadline = [DateTime]::UtcNow.AddSeconds(45)
        $piWebReady = $false
        do {
            if (Test-PiWebListening) {
                $piWebProgress.Stage = 'CheckHome'
                $piWebReady = Test-PiWebReady
                if ($piWebReady) { break }
            }
            $piWebProcess.Refresh()
            if ($piWebProcess.HasExited) { throw "Pi Web exited during startup. See $piWebLogDir\stderr.log." }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $piWebDeadline)

        if (-not $piWebReady) { throw "Pi Web did not become ready in time. See $piWebLogDir." }
    }

    $piWebProgress.Stage = 'Ready'
    if (-not $NoBrowser) { Start-Process -FilePath $piWebUrl }
    Write-Output $piWebUrl
} catch {
    $piWebMessage = $_.Exception.Message
} finally {
    if ($piWebOwnsMutex) { $piWebMutex.ReleaseMutex() }
    $piWebMutex.Dispose()
    Stop-PiWebProgress
}

if ($null -ne $piWebMessage) {
    if (-not $NoBrowser -and [Environment]::UserInteractive) {
        Add-Type -AssemblyName PresentationFramework
        [System.Windows.MessageBox]::Show("Pi Web 启动失败：`n$piWebMessage", 'Pi Web', 'OK', 'Error') | Out-Null
    }
    Write-Error $piWebMessage -ErrorAction Continue
    exit 1
}
