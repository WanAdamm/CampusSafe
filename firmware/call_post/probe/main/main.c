// Reachability check only: no MQTT credentials used, no SOS, no radio scans.
#include <string.h>
#include "campussafe_secrets.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "lwip/netdb.h"
#include "lwip/sockets.h"
#include "nvs_flash.h"

static EventGroupHandle_t network;
static const char *TAG = "hotspot-probe";

static void wifi_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && (id == WIFI_EVENT_STA_START || id == WIFI_EVENT_STA_DISCONNECTED)) {
        xEventGroupClearBits(network, BIT0);
        esp_wifi_connect();
    }
    if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) xEventGroupSetBits(network, BIT0);
}

void app_main(void)
{
    ESP_LOGI(TAG, "DRILL — not monitored for emergencies.");
    esp_err_t nvs = nvs_flash_init();
    if (nvs != ESP_OK) {
        ESP_LOGE(TAG, "Could not initialise Wi-Fi storage; stopping without erasing NVS");
        return;
    }
    network = xEventGroupCreate();
    ESP_ERROR_CHECK(network ? ESP_OK : ESP_ERR_NO_MEM);
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event, NULL));
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    wifi_config_t wifi = {0};
    strncpy((char *)wifi.sta.ssid, CAMPUSSAFE_WIFI_SSID, sizeof(wifi.sta.ssid) - 1);
    strncpy((char *)wifi.sta.password, CAMPUSSAFE_WIFI_PASSWORD, sizeof(wifi.sta.password) - 1);
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi));
    ESP_ERROR_CHECK(esp_wifi_start());

    while (true) {
        if (!(xEventGroupWaitBits(network, BIT0, pdFALSE, pdTRUE, pdMS_TO_TICKS(15000)) & BIT0)) {
            ESP_LOGW(TAG, "Hotspot connection not established");
            continue;
        }
        struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM};
        struct addrinfo *address = NULL;
        int resolved = getaddrinfo(CAMPUSSAFE_MQTT_HOST, "22", &hints, &address);
        if (resolved != 0 || !address) {
            ESP_LOGW(TAG, "Pi 5 LAN address could not be resolved");
        } else {
            int fd = socket(address->ai_family, address->ai_socktype, address->ai_protocol);
            if (fd >= 0) {
                struct timeval timeout = {.tv_sec = 5};
                setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
                int result = connect(fd, address->ai_addr, address->ai_addrlen);
                ESP_LOGI(TAG, result == 0 ? "PASS: hotspot clients can reach Pi 5 TCP/22" :
                         "FAIL: hotspot clients cannot reach Pi 5 TCP/22");
                close(fd);
            } else {
                ESP_LOGW(TAG, "Could not open test socket");
            }
            freeaddrinfo(address);
        }
        vTaskDelay(pdMS_TO_TICKS(10000));
    }
}
