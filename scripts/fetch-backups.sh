U=admin P='20262026Mp3' H=10.10.10.1:4443

curl -sk -c /tmp/j --data-urlencode "username=$U" --data-urlencode "secretkey=$P" -d ajax=1 https://$H/logincheck -o /dev/null \
&& curl -sk -b /tmp/j "https://$H/api/v2/monitor/system/config/backup?destination=file&file_format=yaml&scope=global" -o fw1.yaml
