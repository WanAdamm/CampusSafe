#!/usr/bin/env bash
# Run as root on the lab VM. Does not touch the existing CPC357 Mosquitto.
set -euo pipefail
ip="${1:?pass the reserved public IPv4 address}"
dir=/etc/campussafe-cloud
conf="$dir/mosquitto.conf"
if [[ -e "$conf" || -e /etc/systemd/system/campussafe-cloud-mqtt.service ]]; then
  echo "CampusSafe VM broker already provisioned; refusing to overwrite" >&2
  exit 1
fi
install -d -m 700 "$dir"
openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 365 \
  -keyout "$dir/ca.key" -out "$dir/ca.crt" \
  -subj '/CN=CampusSafe VM MQTT CA' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -sha256 -nodes \
  -keyout "$dir/server.key" -out "$dir/server.csr" \
  -subj "/CN=$ip" >/dev/null 2>&1
printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:%s\n' "$ip" > "$dir/server.ext"
openssl x509 -req -in "$dir/server.csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" \
  -CAcreateserial -out "$dir/server.crt" -days 365 -sha256 \
  -extfile "$dir/server.ext" >/dev/null 2>&1
openssl verify -CAfile "$dir/ca.crt" "$dir/server.crt"
openssl x509 -in "$dir/server.crt" -noout -ext subjectAltName
install -m 600 /dev/null "$dir/credentials"
post_pass="$(openssl rand -hex 24)"
bridge_pass="$(openssl rand -hex 24)"
printf 'POST_PASSWORD=%s\nBRIDGE_PASSWORD=%s\n' "$post_pass" "$bridge_pass" > "$dir/credentials"
mosquitto_passwd -b -c "$dir/passwd" post_01 "$post_pass"
mosquitto_passwd -b "$dir/passwd" bridge_pi5 "$bridge_pass"
cat > "$dir/acl" <<'EOF'
user post_01
topic write campussafe/sos/post_01
topic write campussafe/health/post_01
topic write campussafe/metrics/zone_c
topic read campussafe/command/post_01

user bridge_pi5
topic read campussafe/sos/post_01
topic read campussafe/health/post_01
topic read campussafe/metrics/zone_c
topic write campussafe/command/post_01
EOF
cat > "$conf" <<EOF
listener 8883 0.0.0.0
allow_anonymous false
password_file $dir/passwd
acl_file $dir/acl
certfile $dir/server.crt
keyfile $dir/server.key
tls_version tlsv1.2
persistence true
persistence_location /var/lib/campussafe-cloud/
EOF
install -d -o mosquitto -g mosquitto -m 700 /var/lib/campussafe-cloud
chown root:mosquitto "$dir" "$dir/passwd" "$dir/acl" "$dir/server.crt" "$dir/server.key" "$dir/ca.crt"
chmod 750 "$dir"
chmod 640 "$dir/passwd" "$dir/acl" "$dir/server.crt" "$dir/server.key" "$dir/ca.crt"
if [[ -e /etc/apparmor.d/local/mosquitto ]]; then
  echo "Existing Mosquitto AppArmor override; inspect it before provisioning" >&2
  exit 1
fi
cat > /etc/apparmor.d/local/mosquitto <<'EOF'
  /etc/campussafe-cloud/** r,
  /var/lib/campussafe-cloud/ rw,
  /var/lib/campussafe-cloud/** rwk,
EOF
apparmor_parser -r /etc/apparmor.d/mosquitto
cat > /etc/systemd/system/campussafe-cloud-mqtt.service <<EOF
[Unit]
Description=CampusSafe drill-only VM MQTT broker
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
User=mosquitto
Group=mosquitto
ExecStart=/usr/sbin/mosquitto -c $conf
Restart=on-failure
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now campussafe-cloud-mqtt
systemctl is-active --quiet campussafe-cloud-mqtt
echo "CampusSafe TLS broker active; existing CPC357 broker untouched"
