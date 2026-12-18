@echo off
rem Fake docker for test/containerHost.test.ts: "docker container inspect <name>".
if "%3"=="missing" (
  echo Error response from daemon: No such container: missing 1>&2
  exit /b 1
)
if "%3"=="denied" (
  echo permission denied while trying to connect to the docker API 1>&2
  exit /b 1
)
if "%3"=="down" (
  echo error during connect: the docker daemon is not running 1>&2
  exit /b 1
)
set status=running
set maintainer=Dynamics SMB
if "%3"=="stopped" set status=exited
if "%3"=="other" set maintainer=Someone
echo [{"State":{"Status":"%status%"},"Config":{"Labels":{"maintainer":"%maintainer%","version":"29.0.1.0"}}}]
