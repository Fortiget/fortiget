U=admin P='20262026Mp3'

mapfile -t devices < <(shuf ../devices.txt)

for dev in "${devices[@]}"; do
  echo "Fetch ${dev}"
  
  curl -#sk -c /tmp/j --data-urlencode "username=$U" --data-urlencode "secretkey=$P" -d ajax=1 https://$dev/logincheck -o /dev/null \
  && curl -#sk -b /tmp/j "https://$dev/api/v2/monitor/system/config/backup?destination=file&file_format=yaml&scope=global" -o "${dev}.yaml"

  echo "Done fetching ${dev}"
done

echo "All finished."
