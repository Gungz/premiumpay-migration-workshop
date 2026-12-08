# Kafka Connect with the two connectors of the Lab 6 pipeline (plan section 5.2):
#   kafka-connect-couchbase  source, DCP -> Kafka   https://docs.couchbase.com/kafka-connector/current/
#   mongo-kafka-connect      sink, Kafka -> Atlas   https://www.mongodb.com/docs/kafka-connector/current/
# Plain Apache Kafka (no Confluent Hub client): the connector archives are downloaded in a first stage.
# Kafka 3.9 on purpose: the transform service uses kafkajs, which predates Kafka 4.0's protocol cleanup.
ARG KAFKA_VERSION=3.9.1

FROM alpine:3.20 AS plugins
ARG COUCHBASE_CONNECTOR=4.3.8
ARG MONGODB_CONNECTOR=3.1.3
RUN apk add --no-cache wget unzip \
 && mkdir -p /plugins/mongo-kafka-connect && cd /plugins \
 && wget -q "https://packages.couchbase.com/clients/kafka/${COUCHBASE_CONNECTOR}/couchbase-kafka-connect-couchbase-${COUCHBASE_CONNECTOR}.zip" \
 && unzip -q "couchbase-kafka-connect-couchbase-${COUCHBASE_CONNECTOR}.zip" && rm "couchbase-kafka-connect-couchbase-${COUCHBASE_CONNECTOR}.zip" \
 && wget -q -O "mongo-kafka-connect/mongo-kafka-connect-${MONGODB_CONNECTOR}-all.jar" \
      "https://repo1.maven.org/maven2/org/mongodb/kafka/mongo-kafka-connect/${MONGODB_CONNECTOR}/mongo-kafka-connect-${MONGODB_CONNECTOR}-all.jar" \
 && ls -R /plugins | head -20

FROM apache/kafka:${KAFKA_VERSION}
COPY --from=plugins /plugins /opt/connectors
COPY connect-distributed.properties /opt/kafka/config/premiumpay-connect.properties
EXPOSE 8083
CMD ["/opt/kafka/bin/connect-distributed.sh", "/opt/kafka/config/premiumpay-connect.properties"]
