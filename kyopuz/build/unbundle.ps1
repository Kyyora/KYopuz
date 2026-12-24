# On GitHub: go to the merge that the robot's first job made and has not pushed.
$ErrorActionPreference = 'Stop'
$file = (Resolve-Path 'bundle/merge.bundle').Path
git fetch -q $file 'refs/heads/next:refs/heads/next'
if ($LASTEXITCODE) { throw 'the merge could not be read' }
git checkout -q next
if ($LASTEXITCODE) { throw 'the merge could not be checked out' }
git log -1 --format='on %h %s'
