' 每天由「任务计划程序」指到这里：静默跑 tools/daily-words.mjs --notify，不闪 node 的窗口。
' 路径自己算，不用把绝对路径抄第二遍——项目目录挪走也照跑。
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = root
sh.Run "node """ & root & "\tools\daily-words.mjs"" --notify", 0, False
