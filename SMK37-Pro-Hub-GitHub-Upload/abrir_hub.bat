@echo off
title Hub Pessoal - M-VAVE SMK-37 Pro
cd /d "%~dp0"
echo ============================================================
echo   HUB PESSOAL DE FIRMWARES - M-VAVE SMK-37 Pro
echo ============================================================
echo.
echo Iniciando servidor local seguro em http://127.0.0.1:8765 ...
echo Mantenha esta janela preta aberta enquanto usar o Hub no Chrome/Edge.
echo Para encerrar depois, basta fechar esta janela.
echo.
start "" "http://127.0.0.1:8765/index.html"
where python >nul 2>nul
if %errorlevel%==0 (
  python -m http.server 8765 --bind 127.0.0.1
  goto :eof
)
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$l=[System.Net.HttpListener]::new(); $l.Prefixes.Add('http://127.0.0.1:8765/'); $l.Start(); " ^
  "$mime=@{'.html'='text/html; charset=utf-8';'.mjs'='application/javascript; charset=utf-8';'.js'='application/javascript; charset=utf-8';'.json'='application/json; charset=utf-8';'.css'='text/css; charset=utf-8';'.fwsc'='application/octet-stream'}; " ^
  "while($l.IsListening){ $c=$l.GetContext(); $p=$c.Request.Url.AbsolutePath.TrimStart('/').Replace('/','\'); if(!$p){$p='index.html'}; if($p.Contains('..')){$c.Response.StatusCode=403;$c.Response.Close();continue}; $f=Join-Path (Get-Location) $p; " ^
  "if(Test-Path $f -PathType Leaf){ $ext=[IO.Path]::GetExtension($f).ToLower(); $c.Response.ContentType=if($mime[$ext]){$mime[$ext]}else{'application/octet-stream'}; $b=[IO.File]::ReadAllBytes($f); $c.Response.ContentLength64=$b.Length; $c.Response.OutputStream.Write($b,0,$b.Length) } else { $c.Response.StatusCode=404 }; $c.Response.Close() }"
