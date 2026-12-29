import java.util.Map;
import site.oheo.logged.LoggedClient;

public final class JavaExample {
    public static void main(String[] args) {
        LoggedClient.Config config = LoggedClient.Config.builder()
                .environment("production")
                .build();

        try (LoggedClient logged = new LoggedClient(System.getenv("LOGGED_API_KEY"), config)) {
            logged.info("Checkout completed", Map.of(
                    "orderId", "ord_123",
                    "metadata", Map.of("attempt", 1)
            ));

            try {
                chargePayment();
            } catch (RuntimeException error) {
                logged.captureException(error, Map.of("service", "billing"));
            }
            logged.flush();
        }
    }

    private static void chargePayment() {
        // Replace with application work.
    }
}
