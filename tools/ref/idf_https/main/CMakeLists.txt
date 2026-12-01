idf_component_register(SRCS "https.c"
                    PRIV_REQUIRES esp_wifi nvs_flash esp_http_client mbedtls
                    INCLUDE_DIRS ".")
