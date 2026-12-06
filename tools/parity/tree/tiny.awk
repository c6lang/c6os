BEGIN { print "awk-begin" }
{ print NR ": " $0 }
