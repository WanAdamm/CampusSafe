#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdatomic.h>
#include <string.h>
#include <time.h>

#include "cJSON.h"
#include "campussafe_secrets.h"
#include "driver/gpio.h"
#include "esp_bt.h"
#include "esp_bt_main.h"
#include "esp_gap_ble_api.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_sntp.h"
#include "esp_wifi.h"
#include "mqtt_client.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "mbedtls/md.h"

// Cytron Maker Feather AIoT S3: A4 and D4 are the SAME GPIO4.
// Move the SOS button from A4 to A3 before powering this wiring.
#define SOS_PIN GPIO_NUM_5  // A3
#define PIR_PIN GPIO_NUM_4  // left Maker Port D4
#define VP_ENABLE_PIN GPIO_NUM_11
#define LED_PIN GPIO_NUM_6  // A2
#define TEST_PIN GPIO_NUM_8
#define SOS_TOPIC "campussafe/sos/post_01"
#define COMMAND_TOPIC "campussafe/command/post_01"
#define HEALTH_TOPIC "campussafe/health/post_01"
#define METRIC_TOPIC "campussafe/metrics/zone_c"
#define DRILL_LABEL "DRILL — not monitored for emergencies."

static const char *TAG = "campussafe-post";
static esp_mqtt_client_handle_t mqtt;
static nvs_handle_t settings;
static atomic_bool connected;
static QueueHandle_t commands;
typedef struct {
    char incident_id[37];
    bool received;
} post_command;
static char pending_id[37];
static char pending_at[32];
static char last_id[37];
static uint8_t pending_pir;
static uint8_t acked;
static enum { IDLE, UNCONFIRMED, RECEIVED, ACKNOWLEDGED } feedback;
static bool valid_time(void);
static void utc_timestamp(char *out, size_t size);
static void new_event_id(char out[37]);

// Only per-window keyed digests exist in RAM; the raw address never leaves the BLE callback.
#define BLE_MAX_SEEN 1024
static portMUX_TYPE ble_lock = portMUX_INITIALIZER_UNLOCKED;
static uint8_t ble_salt[32], ble_seen[BLE_MAX_SEEN][16];
static unsigned ble_generation;
static size_t ble_used;
static bool ble_scanning, ble_overflow;
static time_t ble_window = -1;
static bool ble_full_window;

static void ble_gap_event(esp_gap_ble_cb_event_t event, esp_ble_gap_cb_param_t *param)
{
    if (event == ESP_GAP_BLE_SCAN_PARAM_SET_COMPLETE_EVT) {
        if (param->scan_param_cmpl.status == ESP_BT_STATUS_SUCCESS &&
            esp_ble_gap_start_scanning(0) != ESP_OK) {
            portENTER_CRITICAL(&ble_lock);
            ble_overflow = true;
            portEXIT_CRITICAL(&ble_lock);
        }
    } else if (event == ESP_GAP_BLE_SCAN_START_COMPLETE_EVT) {
        portENTER_CRITICAL(&ble_lock);
        ble_scanning = param->scan_start_cmpl.status == ESP_BT_STATUS_SUCCESS;
        portEXIT_CRITICAL(&ble_lock);
    } else if (event == ESP_GAP_BLE_SCAN_STOP_COMPLETE_EVT) {
        portENTER_CRITICAL(&ble_lock);
        ble_scanning = false;
        ble_overflow = true;
        portEXIT_CRITICAL(&ble_lock);
    } else if (event == ESP_GAP_BLE_SCAN_RESULT_EVT &&
               param->scan_rst.search_evt == ESP_GAP_SEARCH_INQ_RES_EVT) {
        const mbedtls_md_info_t *sha = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
        uint8_t address[7], digest[32], salt[32];
        unsigned generation;
        memcpy(address, param->scan_rst.bda, 6);
        address[6] = param->scan_rst.ble_addr_type;
        portENTER_CRITICAL(&ble_lock);
        generation = ble_generation;
        memcpy(salt, ble_salt, sizeof(salt));
        portEXIT_CRITICAL(&ble_lock);
        int hashed = sha ? mbedtls_md_hmac(sha, salt, sizeof(salt),
                                          address, sizeof(address), digest) : -1;
        portENTER_CRITICAL(&ble_lock);
        if (ble_window >= 0 && ble_scanning && !ble_overflow &&
            generation == ble_generation && hashed == 0) {
            size_t i = 0;
            while (i < ble_used && memcmp(ble_seen[i], digest, 16) != 0) ++i;
            if (i == ble_used) {
                if (ble_used < BLE_MAX_SEEN) memcpy(ble_seen[ble_used++], digest, 16);
                else ble_overflow = true;
            }
        } else if (hashed != 0) {
            ble_overflow = true;
        }
        portEXIT_CRITICAL(&ble_lock);
        memset(address, 0, sizeof(address));
        memset(digest, 0, sizeof(digest));
        memset(salt, 0, sizeof(salt));
    }
}

static void publish_ble_window(time_t start, bool healthy, size_t count)
{
    if (!connected || !valid_time() || !healthy) return;
    char timestamp[32], window_start[32], id[37];
    utc_timestamp(timestamp, sizeof(timestamp));
    struct tm utc;
    gmtime_r(&start, &utc);
    strftime(window_start, sizeof(window_start), "%Y-%m-%dT%H:%M:%SZ", &utc);
    new_event_id(id);
    cJSON *message = cJSON_CreateObject();
    if (!message) return;
    cJSON_AddNumberToObject(message, "schema_version", 1);
    cJSON_AddStringToObject(message, "event_id", id);
    cJSON_AddStringToObject(message, "node_id", "post_01");
    cJSON_AddStringToObject(message, "timestamp", timestamp);
    cJSON_AddStringToObject(message, "zone_id", "zone_c");
    cJSON_AddStringToObject(message, "window_start", window_start);
    cJSON_AddNullToObject(message, "wifi_count");
    cJSON_AddNumberToObject(message, "ble_count", count);
    cJSON_AddBoolToObject(message, "wifi_healthy", false);
    cJSON_AddBoolToObject(message, "ble_healthy", true);
    char *json = cJSON_PrintUnformatted(message);
    if (json) {
        // Queue BLE telemetry instead of blocking the SOS button loop on the network.
        esp_mqtt_client_enqueue(mqtt, METRIC_TOPIC, json, 0, 1, 0, true);
        cJSON_free(json);
    }
    cJSON_Delete(message);
}

static void ble_window_tick(void)
{
    time_t now = time(NULL);
    if (!valid_time()) return;
    time_t start = now - now % 60;
    if (start == ble_window) return;
    bool healthy;
    size_t count;
    time_t previous;
    uint8_t fresh_salt[32];
    esp_fill_random(fresh_salt, sizeof(fresh_salt));
    portENTER_CRITICAL(&ble_lock);
    previous = ble_window;
    healthy = ble_full_window && ble_scanning && !ble_overflow;
    count = ble_used;
    ble_window = start;
    ble_full_window = previous >= 0 && start - previous == 60;
    ble_used = 0;
    ble_overflow = false;
    memcpy(ble_salt, fresh_salt, sizeof(ble_salt));
    ++ble_generation;
    portEXIT_CRITICAL(&ble_lock);
    memset(fresh_salt, 0, sizeof(fresh_salt));
    if (previous >= 0 && start - previous == 60)
        publish_ble_window(previous, healthy, count);
}

static void start_ble(void)
{
    ESP_ERROR_CHECK(esp_bt_controller_mem_release(ESP_BT_MODE_CLASSIC_BT));
    esp_bt_controller_config_t config = BT_CONTROLLER_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_bt_controller_init(&config));
    ESP_ERROR_CHECK(esp_bt_controller_enable(ESP_BT_MODE_BLE));
    ESP_ERROR_CHECK(esp_bluedroid_init());
    ESP_ERROR_CHECK(esp_bluedroid_enable());
    ESP_ERROR_CHECK(esp_ble_gap_register_callback(ble_gap_event));
    esp_ble_scan_params_t scan = {
        .scan_type = BLE_SCAN_TYPE_PASSIVE,
        .own_addr_type = BLE_ADDR_TYPE_PUBLIC,
        .scan_filter_policy = BLE_SCAN_FILTER_ALLOW_ALL,
        .scan_interval = 0x80,
        .scan_window = 0x40,
        .scan_duplicate = BLE_SCAN_DUPLICATE_DISABLE,
    };
    ESP_ERROR_CHECK(esp_ble_gap_set_scan_params(&scan));
}

static bool save_pending(void)
{
    return nvs_set_str(settings, "pending_id", pending_id) == ESP_OK &&
           nvs_set_str(settings, "pending_at", pending_at) == ESP_OK &&
           nvs_set_u8(settings, "pending_pir", pending_pir) == ESP_OK &&
           nvs_commit(settings) == ESP_OK;
}

static bool valid_time(void)
{
    return time(NULL) > 1700000000; // Never invent a clock value on an unsynced device.
}

static void utc_timestamp(char *out, size_t size)
{
    time_t now = time(NULL);
    struct tm utc;
    gmtime_r(&now, &utc);
    strftime(out, size, "%Y-%m-%dT%H:%M:%SZ", &utc);
}

static void new_event_id(char out[37])
{
    uint8_t bytes[16];
    esp_fill_random(bytes, sizeof(bytes));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    snprintf(out, 37,
             "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-"
             "%02x%02x%02x%02x%02x%02x",
             bytes[0], bytes[1], bytes[2], bytes[3],
             bytes[4], bytes[5], bytes[6], bytes[7],
             bytes[8], bytes[9], bytes[10], bytes[11],
             bytes[12], bytes[13], bytes[14], bytes[15]);
}

static void send_pending(void)
{
    if (!connected || !pending_id[0] || !valid_time()) return;
    // If the clock was unknown at press time, timestamp means first send time.
    if (!pending_at[0]) {
        utc_timestamp(pending_at, sizeof(pending_at));
        if (!save_pending()) {
            pending_at[0] = '\0';
            ESP_LOGE(TAG, "Could not persist SOS timestamp");
            return;
        }
    }
    cJSON *message = cJSON_CreateObject();
    if (!message) return;
    cJSON_AddNumberToObject(message, "schema_version", 1);
    cJSON_AddStringToObject(message, "event_id", pending_id);
    cJSON_AddStringToObject(message, "node_id", "post_01");
    cJSON_AddStringToObject(message, "timestamp", pending_at);
    cJSON_AddBoolToObject(message, "pir_motion", pending_pir != 0);
    char *json = cJSON_PrintUnformatted(message);
    if (json) {
        // QoS 1; retransmissions retain the SAME event ID until Pi receipt.
        esp_mqtt_client_publish(mqtt, SOS_TOPIC, json, 0, 1, 0);
        cJSON_free(json);
    }
    cJSON_Delete(message);
}

static void publish_health(void)
{
    if (!connected || !valid_time()) return;
    char timestamp[32], id[37];
    utc_timestamp(timestamp, sizeof(timestamp));
    new_event_id(id);
    cJSON *message = cJSON_CreateObject();
    if (!message) return;
    cJSON_AddNumberToObject(message, "schema_version", 1);
    cJSON_AddStringToObject(message, "event_id", id);
    cJSON_AddStringToObject(message, "node_id", "post_01");
    cJSON_AddStringToObject(message, "timestamp", timestamp);
    cJSON_AddBoolToObject(message, "online", true);
    char *json = cJSON_PrintUnformatted(message);
    if (json) {
        esp_mqtt_client_publish(mqtt, HEALTH_TOPIC, json, 0, 1, 0);
        cJSON_free(json);
    }
    cJSON_Delete(message);
}

static void mqtt_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    esp_mqtt_event_handle_t event = data;
    if (id == MQTT_EVENT_CONNECTED) {
        esp_mqtt_client_subscribe(mqtt, COMMAND_TOPIC, 1);
        atomic_store(&connected, true);
    } else if (id == MQTT_EVENT_DISCONNECTED) {
        atomic_store(&connected, false);
    } else if (id == MQTT_EVENT_DATA &&
               event->topic_len == strlen(COMMAND_TOPIC) &&
               memcmp(event->topic, COMMAND_TOPIC, event->topic_len) == 0 &&
               event->data_len == event->total_data_len &&
               event->data_len < 512) {
        cJSON *command = cJSON_ParseWithLength(event->data, event->data_len);
        if (!command) return;
        const cJSON *version = cJSON_GetObjectItemCaseSensitive(command, "schema_version");
        const cJSON *incident = cJSON_GetObjectItemCaseSensitive(command, "incident_id");
        const cJSON *state = cJSON_GetObjectItemCaseSensitive(command, "state");
        if (cJSON_IsNumber(version) && version->valueint == 1 &&
            cJSON_IsString(incident) && cJSON_IsString(state) &&
            strlen(incident->valuestring) == 36 &&
            (strcmp(state->valuestring, "received") == 0 ||
             strcmp(state->valuestring, "acknowledged") == 0)) {
            post_command command = {0};
            memcpy(command.incident_id, incident->valuestring, 36);
            command.received = strcmp(state->valuestring, "received") == 0;
            xQueueSend(commands, &command, 0);
        }
        cJSON_Delete(command);
    }
}

static void wifi_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && (id == WIFI_EVENT_STA_START || id == WIFI_EVENT_STA_DISCONNECTED))
        esp_wifi_connect();
    if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        static bool started;
        if (!started) {
            esp_sntp_setoperatingmode(SNTP_OPMODE_POLL);
            esp_sntp_setservername(0, CAMPUSSAFE_NTP_HOST);
            esp_sntp_init();
            started = true;
        }
    }
}

void app_main(void)
{
    ESP_ERROR_CHECK(nvs_flash_init());
    ESP_ERROR_CHECK(nvs_open("post_01", NVS_READWRITE, &settings));
    size_t size = sizeof(pending_id);
    if (nvs_get_str(settings, "pending_id", pending_id, &size) != ESP_OK) pending_id[0] = '\0';
    size = sizeof(pending_at);
    if (nvs_get_str(settings, "pending_at", pending_at, &size) != ESP_OK) pending_at[0] = '\0';
    size = sizeof(last_id);
    if (nvs_get_str(settings, "last_id", last_id, &size) != ESP_OK) last_id[0] = '\0';
    if (nvs_get_u8(settings, "pending_pir", &pending_pir) != ESP_OK) pending_pir = 0;
    if (nvs_get_u8(settings, "acked", &acked) != ESP_OK) acked = 0;
    feedback = pending_id[0] ? UNCONFIRMED :
               last_id[0] ? (acked ? ACKNOWLEDGED : RECEIVED) : IDLE;

    gpio_config_t outputs = {
        .pin_bit_mask = 1ULL << LED_PIN, .mode = GPIO_MODE_OUTPUT,
    };
    gpio_config_t inputs = {
        .pin_bit_mask = (1ULL << SOS_PIN) | (1ULL << TEST_PIN),
        .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    gpio_config_t pir = {
        .pin_bit_mask = 1ULL << PIR_PIN, .mode = GPIO_MODE_INPUT,
        .pull_down_en = GPIO_PULLDOWN_ENABLE,
    };
    gpio_config_t vp = {
        .pin_bit_mask = 1ULL << VP_ENABLE_PIN, .mode = GPIO_MODE_OUTPUT,
    };
    ESP_ERROR_CHECK(gpio_config(&outputs));
    ESP_ERROR_CHECK(gpio_config(&inputs));
    ESP_ERROR_CHECK(gpio_config(&pir));
    ESP_ERROR_CHECK(gpio_config(&vp));
    gpio_set_level(VP_ENABLE_PIN, 1); // IDF does not enable the Maker Port's 3.3V VP rail for us.
    ESP_LOGI(TAG, "%s", DRILL_LABEL);
    commands = xQueueCreate(16, sizeof(post_command));
    ESP_ERROR_CHECK(commands ? ESP_OK : ESP_ERR_NO_MEM);

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();
    wifi_init_config_t wifi_init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&wifi_init));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event, NULL));
    wifi_config_t wifi = {0};
    strncpy((char *)wifi.sta.ssid, CAMPUSSAFE_WIFI_SSID, sizeof(wifi.sta.ssid) - 1);
    strncpy((char *)wifi.sta.password, CAMPUSSAFE_WIFI_PASSWORD, sizeof(wifi.sta.password) - 1);
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi));
    ESP_ERROR_CHECK(esp_wifi_start());
    start_ble();

    esp_mqtt_client_config_t config = {
        .broker.address.hostname = CAMPUSSAFE_MQTT_HOST,
        .broker.address.port = CAMPUSSAFE_MQTT_PORT,
        .broker.address.transport = MQTT_TRANSPORT_OVER_SSL,
        .broker.verification.certificate = CAMPUSSAFE_MQTT_CA_PEM,
        .credentials.username = CAMPUSSAFE_MQTT_USER,
        .credentials.client_id = "campussafe-post_01",
        .credentials.authentication.password = CAMPUSSAFE_MQTT_PASSWORD,
    };
    mqtt = esp_mqtt_client_init(&config);
    ESP_ERROR_CHECK(esp_mqtt_client_register_event(mqtt, ESP_EVENT_ANY_ID, mqtt_event, NULL));
    ESP_ERROR_CHECK(esp_mqtt_client_start(mqtt));

    int last_sos = 1, last_test = 1, stable_sos = 1, stable_test = 1;
    int sos_ticks = 0, test_ticks = 0;
    unsigned tick = 0;
    unsigned pressed_until = 0;
    while (true) {
        post_command command;
        while (xQueueReceive(commands, &command, 0) == pdTRUE) {
            if (command.received && pending_id[0] &&
                strcmp(command.incident_id, pending_id) == 0) {
                if (nvs_set_str(settings, "last_id", pending_id) == ESP_OK &&
                    nvs_set_u8(settings, "acked", 0) == ESP_OK &&
                    nvs_erase_key(settings, "pending_id") == ESP_OK &&
                    nvs_erase_key(settings, "pending_at") == ESP_OK &&
                    nvs_erase_key(settings, "pending_pir") == ESP_OK &&
                    nvs_commit(settings) == ESP_OK) {
                    strcpy(last_id, pending_id);
                    pending_id[0] = pending_at[0] = '\0';
                    acked = 0;
                    feedback = RECEIVED;
                    ESP_LOGI(TAG, "Pi receipt confirmed (drill only)");
                }
            } else if (!command.received && !pending_id[0] && last_id[0] &&
                       strcmp(command.incident_id, last_id) == 0) {
                if (nvs_set_u8(settings, "acked", 1) == ESP_OK &&
                    nvs_commit(settings) == ESP_OK) {
                    acked = 1;
                    feedback = ACKNOWLEDGED;
                    ESP_LOGI(TAG, "Operator acknowledged (drill only)");
                }
            }
        }
        int sos = gpio_get_level(SOS_PIN), test = gpio_get_level(TEST_PIN);
        sos_ticks = sos == last_sos ? sos_ticks + 1 : 0;
        test_ticks = test == last_test ? test_ticks + 1 : 0;
        if (sos_ticks == 5 && sos != stable_sos) {
            stable_sos = sos;
            if (!sos && !pending_id[0]) {
                new_event_id(pending_id);
                pending_pir = gpio_get_level(PIR_PIN) == 1;
                if (valid_time()) utc_timestamp(pending_at, sizeof(pending_at));
                else pending_at[0] = '\0';
                if (save_pending()) {
                    feedback = UNCONFIRMED;
                    pressed_until = tick + 6;
                    ESP_LOGI(TAG, "Drill SOS pressed; delivery unconfirmed");
                } else {
                    pending_id[0] = pending_at[0] = '\0';
                    ESP_LOGE(TAG, "Could not persist drill SOS; delivery unconfirmed");
                }
            }
        }
        if (test_ticks == 5) stable_test = test;
        last_sos = sos;
        last_test = test;
        if (pending_id[0] && tick % 50 == 0) send_pending(); // Retry every 5 seconds.
        if (tick % 300 == 0) publish_health();
        ble_window_tick();
        bool lit = !stable_test ? (tick % 2 == 0) :
                   tick < pressed_until ? (tick % 2 == 0) :
                   feedback == ACKNOWLEDGED ? (tick % 20 < 2 || tick % 20 == 4) :
                   feedback == RECEIVED ? true :
                   feedback == UNCONFIRMED ? (tick % 10 < 2) : false;
        gpio_set_level(LED_PIN, lit);
        ++tick;
        vTaskDelay(pdMS_TO_TICKS(100));
    }
}
